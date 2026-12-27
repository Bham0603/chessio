// =============================================================================
// src/engine/neural-mode.js — Chessio Neural Engine Service (M11.3.4)
// =============================================================================
// Content-script-side coordinator for Chessio's independent offline NNUE
// neural evaluation mode.
//
// Architectural Invariants:
//   - Communicates exclusively via MV3 runtime messaging through background.js:
//     never loads .bin weights, never spawns Workers, never fetches URLs,
//     never evaluates code dynamically, and never touches Stockfish evalCache.
//   - Lazy initialization: does not initialize on page load unless requested
//     via init(), analyze(), or restart().
//   - Strictly enforces approved CHNN v1 SHA-256 hash verification, requestId
//     correlation, FEN-key correlation, and stale/out-of-order rejection.
//   - Preserves native side-to-move centipawn & WDL values while normalizing
//     explicitly to White-positive values for unified Chessio UI rendering.
// =============================================================================

(function (global) {
  'use strict';

  const SOURCE = 'chessio-neural';
  const ENGINE_LABEL = 'Chessio Neural';
  const APPROVED_MODEL_HASH = '81c051674b444388db089171e69f8493bca0e793f8758e9c701fd65e6ef9c8f9';
  const APPROVED_MODEL_VERSION = 'CHNN-v1-L256-H32x32-i8';
  const APPROVED_V2C_MODEL_HASH = 'de7511145bad0deb1e3e9d09e64265739b7073e46fdab6a456b22bf38b7aed2a';
  const APPROVED_V2C_MODEL_VERSION = 'CHN2-v2-L384-H64x64-G26-P48-i8';
  const DEFAULT_MODEL_KEY = 'v2c';

  const APPROVED_MODELS = Object.freeze({
    v2c: Object.freeze({
      modelKey: 'v2c',
      engineSource: 'chessio-neural-v2c',
      engineLabel: 'Chessio Neural V2-C',
      archLabel: 'V2-C (L384-H64x64 · 50ms)',
      modelHash: APPROVED_V2C_MODEL_HASH,
      modelVersion: APPROVED_V2C_MODEL_VERSION,
      fileSizeBytes: 8007280,
      numFeat: 20484,
      l1: 384,
      h1: 64,
      h2: 64,
      globalDim: 26,
      policyDim: 48,
      denseBits: 8,
      defaults: Object.freeze({
        maxTimeMs: 50,
        maxDepth: 12,
        quiescenceDepth: 2,
        maxPly: 64,
        multiPV: 3,
        nodeLimit: 250000,
        ttSize: 65536,
        useTT: true,
        useAlphaBeta: true,
        useMoveOrdering: true,
        clearTT: false,
        exactRootAllMoves: false,
        useCheckExtensions: true,
        quietChecksInQ: 1,
        maxCheckExtensions: 2,
        includePolicyHints: true,
        policyOrdering: false,
      }),
    }),
    v1: Object.freeze({
      modelKey: 'v1',
      engineSource: 'chessio-neural-v1',
      engineLabel: 'Chessio Neural V1',
      archLabel: 'V1 Fallback (CHNN L256 · D1+Q2)',
      modelHash: APPROVED_MODEL_HASH,
      modelVersion: APPROVED_MODEL_VERSION,
      fileSizeBytes: 5303244,
      numFeat: 20484,
      l1: 256,
      h1: 32,
      h2: 32,
      globalDim: 0,
      policyDim: 0,
      denseBits: 8,
      defaults: Object.freeze({
        searchDepth: 1,
        quiescenceDepth: 2,
        multiPV: 3,
        nodeLimit: 25000,
        exactRootRanking: true,
        useAlphaBeta: true,
        policyOrdering: false,
      }),
    }),
  });

  function normalizeModelKey(raw) {
    if (typeof raw !== 'string') return null;
    const clean = raw.trim().toLowerCase();
    if (clean === 'v2c' || clean === 'v1') return clean;
    if (clean === 'chessio-neural-v2c') return 'v2c';
    if (clean === 'chessio-neural-v1') return 'v1';
    return null;
  }

  function getModelSpec(modelKey = DEFAULT_MODEL_KEY) {
    return APPROVED_MODELS[normalizeModelKey(modelKey) || DEFAULT_MODEL_KEY];
  }

  function isApprovedNeuralSource(src) {
    return src === SOURCE || src === 'chessio-neural-v1' || src === 'chessio-neural-v2c';
  }

  const MATE_SCORE_CP = 30000;
  const MATE_THRESHOLD_CP = 29000;

  const DEFAULT_DEBOUNCE_MS = 120;
  const DEFAULT_INIT_TIMEOUT_MS = 25000;
  const DEFAULT_ANALYZE_TIMEOUT_MS = 18000;
  const DEFAULT_OPTIONS = APPROVED_MODELS.v1.defaults;
  const DEFAULT_V2C_OPTIONS = APPROVED_MODELS.v2c.defaults;

  function getChessApi() {
    if (global.__chessio && global.__chessio.chess) {
      return global.__chessio.chess;
    }
    if (typeof require === 'function') {
      try {
        const mod = require('../core/chess-rules');
        return (global.__chessio && global.__chessio.chess) || (mod && mod.moveToSAN ? mod : null);
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  function normalizeZero(n) {
    return Object.is(n, -0) ? 0 : n;
  }

  function roundProb(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return 0;
    const clamped = Math.max(0, Math.min(1, num));
    return Math.round(clamped * 1000000) / 1000000;
  }

  function normalizeWdl(rawWdl) {
    if (!rawWdl || typeof rawWdl !== 'object') {
      return { win: 0, draw: 1, loss: 0 };
    }
    let w = Math.max(0, Number(rawWdl.win) || 0);
    let d = Math.max(0, Number(rawWdl.draw) || 0);
    let l = Math.max(0, Number(rawWdl.loss) || 0);
    const sum = w + d + l;
    if (sum > 0) {
      w /= sum;
      d /= sum;
      l /= sum;
    } else {
      d = 1;
    }
    return {
      win: roundProb(w),
      draw: roundProb(d),
      loss: roundProb(l),
    };
  }

  function wdlToPct(wdl) {
    const w = Math.round((wdl.win || 0) * 1000) / 10;
    const d = Math.round((wdl.draw || 0) * 1000) / 10;
    const l = Math.round((wdl.loss || 0) * 1000) / 10;
    return { win: w, draw: d, loss: l };
  }

  function fenPositionKey(fen) {
    if (typeof fen !== 'string') return '';
    const parts = fen.trim().split(/\s+/);
    return `${parts[0] || ''} ${parts[1] || 'w'}`;
  }

  function extractSideToMove(fen) {
    if (typeof fen !== 'string') return 'white';
    const parts = fen.trim().split(/\s+/);
    return parts[1] === 'b' ? 'black' : 'white';
  }

  function flipCpToWhite(cpStm, sideToMove) {
    if (typeof cpStm !== 'number' || !Number.isFinite(cpStm)) return 0;
    return normalizeZero(sideToMove === 'black' ? -cpStm : cpStm);
  }

  function flipWdlToWhite(wdlStm, sideToMove) {
    const norm = normalizeWdl(wdlStm);
    if (sideToMove === 'black') {
      return { win: norm.loss, draw: norm.draw, loss: norm.win };
    }
    return { win: norm.win, draw: norm.draw, loss: norm.loss };
  }

  /**
   * Convert a native side-to-move centipawn score into Chessio's White-positive
   * UI score `{ type: 'cp' | 'mate', value: number, winner?: 'white' | 'black' }`.
   */
  function stmCpToWhiteUiScore(cpStm, sideToMove, terminalInfo = null) {
    if (terminalInfo && terminalInfo.terminal) {
      if (terminalInfo.terminalReason === 'checkmate') {
        const winner = sideToMove === 'black' ? 'white' : 'black';
        return { type: 'mate', value: 0, winner };
      }
      if (
        terminalInfo.terminalReason === 'stalemate' ||
        terminalInfo.terminalReason === 'fifty-move-rule' ||
        terminalInfo.terminalReason === 'insufficient-material' ||
        terminalInfo.terminalReason === 'threefold-repetition'
      ) {
        return { type: 'cp', value: 0 };
      }
    }

    const cp = Number(cpStm);
    if (!Number.isFinite(cp)) return { type: 'cp', value: 0 };

    if (Math.abs(cp) >= MATE_THRESHOLD_CP) {
      const ply = Math.max(1, MATE_SCORE_CP - Math.abs(cp));
      const mateMoves = Math.max(1, Math.ceil(ply / 2));
      const stmMate = cp > 0 ? mateMoves : -mateMoves;
      const whiteMate = sideToMove === 'black' ? -stmMate : stmMate;
      return { type: 'mate', value: normalizeZero(whiteMate) };
    }

    return { type: 'cp', value: Math.round(flipCpToWhite(cp, sideToMove)) };
  }

  function verifyModelHash(hash, allowMissing = false, expectedModelKey = null) {
    if (!hash) {
      if (allowMissing) return { ok: true, hash: null, modelKey: normalizeModelKey(expectedModelKey) || null };
      return { ok: false, code: 'MODEL_HASH_MISSING', error: 'Missing neural model SHA-256 hash' };
    }
    const clean = String(hash).trim().toLowerCase();
    const key = normalizeModelKey(expectedModelKey);
    if (key) {
      const spec = getModelSpec(key);
      if (clean !== spec.modelHash) {
        return {
          ok: false,
          code: 'MODEL_HASH_MISMATCH',
          error: `Unapproved ${spec.modelKey.toUpperCase()} neural model hash: expected ${spec.modelHash}, got ${clean}`,
        };
      }
      return { ok: true, hash: clean, modelKey: key };
    }
    if (clean === APPROVED_V2C_MODEL_HASH) {
      return { ok: true, hash: clean, modelKey: 'v2c' };
    }
    if (clean === APPROVED_MODEL_HASH) {
      return { ok: true, hash: clean, modelKey: 'v1' };
    }
    return {
      ok: false,
      code: 'MODEL_HASH_MISMATCH',
      error: `Unapproved neural model hash: got ${clean}`,
    };
  }

  function inferModelKeyFromRaw(rawData, expectedModelKey = null) {
    const explicitKey = normalizeModelKey(rawData?.modelKey || rawData?.engineSource || expectedModelKey);
    if (explicitKey) return explicitKey;
    const h = rawData?.modelHash ? String(rawData.modelHash).trim().toLowerCase() : '';
    if (h === APPROVED_V2C_MODEL_HASH) return 'v2c';
    if (h === APPROVED_MODEL_HASH) return 'v1';
    const ver = String(rawData?.modelVersion || '');
    if (ver.startsWith('CHN2')) return 'v2c';
    if (ver.startsWith('CHNN')) return 'v1';
    return 'v1';
  }

  /**
   * Normalize raw offscreen/worker NEURAL_RESULT into explicit STM and White-positive
   * representations without calling Stockfish or mutating Stockfish caches.
   */
  function normalizeNeuralResult(rawData, expectedFen = null, opts = {}) {
    if (!rawData || typeof rawData !== 'object') {
      throw Object.assign(new Error('Missing neural result payload'), { code: 'INVALID_RESULT' });
    }
    if (rawData.source && !isApprovedNeuralSource(rawData.source)) {
      throw Object.assign(new Error(`Unexpected neural source: ${rawData.source}`), { code: 'INVALID_SOURCE' });
    }
    if (rawData.policyOrdering === true || rawData.searchEngine === 'v2c-policy') {
      throw Object.assign(new Error('Invalid live neural config: policyOrdering must be false'), { code: 'POLICY_ORDERING_FORBIDDEN' });
    }

    const fen = (typeof rawData.fen === 'string' && rawData.fen.trim()) ? rawData.fen.trim() : (expectedFen || '');
    if (expectedFen && fen && fenPositionKey(fen) !== fenPositionKey(expectedFen)) {
      throw Object.assign(new Error('Neural result FEN does not match requested position'), { code: 'FEN_MISMATCH' });
    }

    const terminal = Boolean(rawData.terminal);
    const aborted = Boolean(rawData.aborted);
    const modelKey = inferModelKeyFromRaw(rawData, opts.expectedModelKey);
    const spec = getModelSpec(modelKey);

    if (!aborted) {
      const hashCheck = verifyModelHash(rawData.modelHash, true, opts.strictModelKey ? modelKey : null);
      if (!hashCheck.ok) {
        throw Object.assign(new Error(hashCheck.error), { code: hashCheck.code });
      }
    }

    const chess = getChessApi();
    const sideToMove = extractSideToMove(fen);
    const rawEval = Number(rawData.evaluationCp);
    const rawStatic = Number(rawData.staticEvalCp);
    const evaluationStmCp = normalizeZero(Number.isFinite(rawEval) ? rawEval : 0);
    const evaluationWhiteCp = flipCpToWhite(evaluationStmCp, sideToMove);
    const staticEvalStmCp = normalizeZero(Number.isFinite(rawStatic) ? rawStatic : evaluationStmCp);
    const staticEvalWhiteCp = flipCpToWhite(staticEvalStmCp, sideToMove);

    const wdlStm = normalizeWdl(rawData.wdl);
    const wdlWhite = flipWdlToWhite(wdlStm, sideToMove);
    const winProbStm = roundProb(
      rawData.winProbability != null ? Number(rawData.winProbability) : (wdlStm.win + 0.5 * wdlStm.draw)
    );
    const winProbWhite = roundProb(wdlWhite.win + 0.5 * wdlWhite.draw);

    const terminalInfo = terminal ? { terminal: true, terminalReason: rawData.terminalReason || 'game_over' } : null;
    const whiteScore = stmCpToWhiteUiScore(evaluationStmCp, sideToMove, terminalInfo);

    const legalMoves = (fen && chess && typeof chess.generateLegalMoves === 'function')
      ? chess.generateLegalMoves(fen)
      : null;
    const legalUciSet = Array.isArray(legalMoves) ? new Set(legalMoves.map((m) => m.uci)) : null;

    const searchDepth = Number.isFinite(Number(rawData.searchDepth ?? rawData.completedDepth))
      ? Number(rawData.searchDepth ?? rawData.completedDepth)
      : (modelKey === 'v2c' ? 1 : 1);
    const quiescenceDepth = Number.isFinite(Number(rawData.quiescenceDepth)) ? Number(rawData.quiescenceDepth) : 2;
    const effectiveDepth = searchDepth + quiescenceDepth;

    const rawRanked = Array.isArray(rawData.rankedMoves) ? rawData.rankedMoves : [];
    const strictLegalRanked = Boolean(opts && opts.filterIllegalRankedMoves);
    const rankedMoves = rawRanked
      .filter((mv) => {
        const uci = mv && (mv.uci || (Array.isArray(mv.pv) && mv.pv[0]));
        if (!uci) return false;
        if (strictLegalRanked && legalUciSet) {
          return legalUciSet.has(String(uci).toLowerCase());
        }
        return true;
      })
      .map((mv, idx) => {
        const rawMvCp = Number(mv.scoreCp ?? mv.evalCp);
        const stmCp = normalizeZero(Number.isFinite(rawMvCp) ? rawMvCp : 0);
        const whiteCp = flipCpToWhite(stmCp, sideToMove);
        const rawMvStatic = Number(mv.staticEvalCp);
        const staticStm = normalizeZero(Number.isFinite(rawMvStatic) ? rawMvStatic : stmCp);
        const staticWhite = flipCpToWhite(staticStm, sideToMove);
        const moveWdlStm = normalizeWdl(mv.wdl);
        const moveWdlWhite = flipWdlToWhite(moveWdlStm, sideToMove);
        const uci = String(mv.uci || (Array.isArray(mv.pv) && mv.pv[0]) || '').toLowerCase();
        const pv = Array.isArray(mv.pv) ? mv.pv.slice() : (uci ? [uci] : []);
        let san = mv.san || null;
        if (!san && uci && fen && chess && typeof chess.moveToSAN === 'function') {
          san = chess.moveToSAN(fen, uci) || null;
        }
        const moveScore = stmCpToWhiteUiScore(stmCp, sideToMove, null);
        return {
          rank: idx + 1,
          uci,
          san: san || uci || '—',
          evalStmCp: stmCp,
          evalWhiteCp: whiteCp,
          scoreCp: stmCp,
          staticEvalStmCp: staticStm,
          staticEvalWhiteCp: staticWhite,
          wdlStm: moveWdlStm,
          wdlWhite: moveWdlWhite,
          wdlStmPct: wdlToPct(moveWdlStm),
          wdlWhitePct: wdlToPct(moveWdlWhite),
          winProbStm: roundProb(mv.winProbability != null && Number.isFinite(Number(mv.winProbability))
            ? Number(mv.winProbability)
            : (moveWdlStm.win + 0.5 * moveWdlStm.draw)),
          winProbWhite: roundProb(moveWdlWhite.win + 0.5 * moveWdlWhite.draw),
          pv,
          whiteScore: moveScore,
        };
      });

    const lines = rankedMoves.map((mv) => ({
      rank: mv.rank,
      pv: mv.pv.slice(),
      score: mv.whiteScore,
      depth: searchDepth,
      quiescenceDepth,
      evalWhiteCp: mv.evalWhiteCp,
      evalStmCp: mv.evalStmCp,
      wdlWhite: mv.wdlWhite,
      wdlStm: mv.wdlStm,
      source: spec.engineSource,
      engineSource: spec.engineSource,
    }));

    const policyHints = [];
    if (!terminal && !aborted && Array.isArray(rawData.policyHints)) {
      for (const ph of rawData.policyHints) {
        if (!ph || !ph.uci) continue;
        const uci = String(ph.uci).trim().toLowerCase();
        if (legalUciSet && !legalUciSet.has(uci)) continue;
        const prob = Number.isFinite(Number(ph.prob)) ? Math.max(0, Math.min(1, Number(ph.prob))) : 0;
        const logit = Number.isFinite(Number(ph.logit)) ? Math.round(Number(ph.logit) * 1000) / 1000 : 0;
        let san = ph.san || null;
        if (!san && fen && chess && typeof chess.moveToSAN === 'function') {
          san = chess.moveToSAN(fen, uci) || null;
        }
        policyHints.push({
          rank: policyHints.length + 1,
          uci,
          san: san || uci,
          prob: Math.round(prob * 10000) / 10000,
          probPct: Math.round(prob * 1000) / 10,
          logit,
        });
      }
    }

    const bestRanked = rankedMoves[0] || null;
    const bestMove = rawData.bestMove || (bestRanked ? bestRanked.uci : null);
    let bestMoveSan = bestRanked ? bestRanked.san : null;
    if (!bestMoveSan && bestMove && fen && chess && typeof chess.moveToSAN === 'function') {
      bestMoveSan = chess.moveToSAN(fen, bestMove) || bestMove;
    }

    const pvList = Array.isArray(rawData.principalVariation) && rawData.principalVariation.length > 0
      ? rawData.principalVariation.slice()
      : (bestRanked ? bestRanked.pv.slice() : (bestMove ? [bestMove] : []));

    const pvSan = (fen && chess && typeof chess.pvToSAN === 'function' && pvList.length > 0)
      ? chess.pvToSAN(fen, pvList)
      : pvList.slice();

    return {
      source: spec.engineSource,
      engineSource: spec.engineSource,
      engineFamily: SOURCE,
      engineLabel: spec.engineLabel,
      modelKey,
      policyOrdering: false,
      searchConfig: rawData.searchConfig || null,
      headInfo: rawData.headInfo || {
        eval: true,
        wdl: true,
        policy: modelKey === 'v2c',
        policyOrderingInLiveSearch: false,
      },
      policyHints,
      requestId: rawData.requestId ?? null,
      tabId: rawData.tabId ?? null,
      fen,
      sideToMove,
      modelVersion: rawData.modelVersion || spec.modelVersion,
      modelHash: rawData.modelHash ? String(rawData.modelHash).toLowerCase() : spec.modelHash,
      bestMove,
      bestMoveSan: bestMoveSan || bestMove || null,
      evaluationCp: evaluationWhiteCp,
      evaluationWhiteCp,
      evaluationStmCp,
      staticEvalCp: staticEvalWhiteCp,
      staticEvalWhiteCp,
      staticEvalStmCp,
      whiteScore,
      wdlStm,
      wdlWhite,
      wdlStmPct: wdlToPct(wdlStm),
      wdlWhitePct: wdlToPct(wdlWhite),
      winProbability: winProbWhite,
      winProbWhite,
      winProbStm,
      rankedMoves,
      lines,
      principalVariation: pvList,
      principalVariationSan: pvSan,
      searchDepth,
      quiescenceDepth,
      requestedDepth: Number.isFinite(Number(rawData.requestedDepth)) ? Number(rawData.requestedDepth) : searchDepth,
      maxSelectiveDepth: Number.isFinite(Number(rawData.maxSelectiveDepth)) ? Number(rawData.maxSelectiveDepth) : searchDepth,
      depthLabel: `D${searchDepth}+Q${quiescenceDepth}`,
      effectiveDepth,
      nodes: Math.max(0, Number(rawData.nodes) || 0),
      nps: Math.max(0, Number(rawData.nps) || 0),
      elapsedMs: Number(rawData.elapsedMs) || 0,
      queueWaitMs: Number(rawData.queueWaitMs) || 0,
      roundTripMs: Number(rawData.roundTripMs) || 0,
      terminal,
      terminalReason: rawData.terminalReason || null,
      aborted,
      abortReason: rawData.abortReason || null,
      nodeLimitHit: Boolean(rawData.nodeLimitHit),
      timeLimitHit: Boolean(rawData.timeLimitHit),
      stoppedReason: rawData.stoppedReason || null,
    };
  }

  function formatDepthBadge(result) {
    if (!result) return 'D1+Q2';
    if (result.terminal) {
      return result.terminalReason === 'checkmate' ? 'MATE' : 'DRAW';
    }
    const d = Number.isFinite(Number(result.searchDepth)) ? Number(result.searchDepth) : 1;
    const q = Number.isFinite(Number(result.quiescenceDepth)) ? Number(result.quiescenceDepth) : 2;
    return `D${d}+Q${q}`;
  }

  function formatWdlSummary(wdlObj, perspectiveLabel = 'White') {
    if (!wdlObj) return `${perspectiveLabel} W/D/L: —`;
    const pct = wdlToPct(wdlObj);
    return `${perspectiveLabel} W ${pct.win.toFixed(0)}% · D ${pct.draw.toFixed(0)}% · L ${pct.loss.toFixed(0)}%`;
  }

  function makeErr(code, message, extra = {}) {
    const err = new Error(message || 'Neural engine error');
    err.code = code || 'NEURAL_ERROR';
    Object.assign(err, extra);
    return err;
  }

  function createNeuralService(config = {}) {
    const setTimeoutFn = config.setTimeout || ((fn, ms) => global.setTimeout(fn, ms));
    const clearTimeoutFn = config.clearTimeout || ((id) => global.clearTimeout(id));
    const defaultDebounceMs = Number.isFinite(Number(config.debounceMs))
      ? Math.max(0, Number(config.debounceMs))
      : DEFAULT_DEBOUNCE_MS;
    const initTimeoutMs = Number.isFinite(Number(config.initTimeoutMs))
      ? Math.max(100, Number(config.initTimeoutMs))
      : DEFAULT_INIT_TIMEOUT_MS;
    const analyzeTimeoutMs = Number.isFinite(Number(config.analyzeTimeoutMs))
      ? Math.max(100, Number(config.analyzeTimeoutMs))
      : DEFAULT_ANALYZE_TIMEOUT_MS;

    let injectedRuntime = config.runtime || null;
    let runtimeListener = null;
    let listenerAttachedRuntime = null;

    function resolveInitialModelKey() {
      const fromConfig = normalizeModelKey(config.modelKey || config.modelVersion);
      if (fromConfig) return fromConfig;
      try {
        const stored = global.__chessio && global.__chessio.storage && typeof global.__chessio.storage.get === 'function'
          ? global.__chessio.storage.get().neuralModelVersion
          : null;
        const fromStorage = normalizeModelKey(stored);
        if (fromStorage) return fromStorage;
      } catch (_) {}
      return DEFAULT_MODEL_KEY;
    }

    let activeModelKey = resolveInitialModelKey();
    let status = 'idle'; // 'idle' | 'initializing' | 'ready' | 'analyzing' | 'stopped' | 'error' | 'disposed'
    let disposed = false;
    let ready = false;
    let modelMetadata = null;
    let lastError = null;
    let lastResult = null;
    let seq = 0;

    let activeInit = null;    // { requestId, timer, retryTimer, resolve, reject, promise, mode }
    let activeAnalyze = null; // { requestId, fen, fenKey, timer, resolve, reject, settled }
    let pendingDebounce = null; // { timer, fen, options, resolve, reject }

    const listeners = new Set();

    function resolveRuntime() {
      if (injectedRuntime) return injectedRuntime;
      if (typeof chrome !== 'undefined' && chrome && chrome.runtime) {
        return chrome.runtime;
      }
      return null;
    }

    function emitStateChange() {
      const snap = getStatus();
      listeners.forEach((fn) => {
        try {
          fn(snap);
        } catch (_) { /* listener safety */ }
      });
    }

    function nextRequestId(prefix = 'neural') {
      seq += 1;
      return `${prefix}-${seq}-${Date.now().toString(36)}`;
    }

    function isAuthenticBackgroundMessage(message, sender, runtime) {
      if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
      if (message.source !== SOURCE) return false;
      if (
        message.type !== 'NEURAL_READY' &&
        message.type !== 'NEURAL_RESULT' &&
        message.type !== 'NEURAL_ERROR'
      ) {
        return false;
      }
      if (sender && typeof sender === 'object') {
        if (sender.tab !== undefined) return false;
        const ownId = runtime && typeof runtime.id === 'string' ? runtime.id : null;
        if (ownId && sender.id && sender.id !== ownId) return false;
      }
      return true;
    }

    function ensureListenerAttached() {
      if (disposed) return null;
      const runtime = resolveRuntime();
      if (!runtime || !runtime.onMessage || typeof runtime.onMessage.addListener !== 'function') {
        return runtime;
      }
      if (listenerAttachedRuntime === runtime && runtimeListener) {
        return runtime;
      }
      detachRuntimeListener();

      runtimeListener = (message, sender) => {
        if (!isAuthenticBackgroundMessage(message, sender, runtime)) return false;
        handleInboundMessage(message);
        return false;
      };
      runtime.onMessage.addListener(runtimeListener);
      listenerAttachedRuntime = runtime;
      return runtime;
    }

    function detachRuntimeListener() {
      if (listenerAttachedRuntime && runtimeListener && listenerAttachedRuntime.onMessage) {
        try {
          if (typeof listenerAttachedRuntime.onMessage.removeListener === 'function') {
            listenerAttachedRuntime.onMessage.removeListener(runtimeListener);
          }
        } catch (_) { /* ignore */ }
      }
      listenerAttachedRuntime = null;
      runtimeListener = null;
    }

    function sendRuntimeMessage(payload, onAckError) {
      const runtime = ensureListenerAttached();
      if (!runtime || typeof runtime.sendMessage !== 'function') {
        if (typeof onAckError === 'function') {
          onAckError('EXTENSION_UNAVAILABLE', 'Extension runtime unavailable');
        }
        return false;
      }
      try {
        const ret = runtime.sendMessage(payload, (resp) => {
          const lastErr = runtime.lastError;
          if (lastErr) {
            if (typeof onAckError === 'function') {
              onAckError('RUNTIME_SEND_ERROR', lastErr.message || String(lastErr));
            }
            return;
          }
          if (resp && typeof resp === 'object' && (resp.status === 'rejected' || resp.status === 'offscreen_error')) {
            if (typeof onAckError === 'function') {
              onAckError(resp.code || 'BACKGROUND_REJECTED', resp.error || 'Background rejected neural request');
            }
          }
        });
        if (ret && typeof ret.then === 'function') {
          ret.then((resp) => {
            if (resp && typeof resp === 'object' && (resp.status === 'rejected' || resp.status === 'offscreen_error')) {
              if (typeof onAckError === 'function') {
                onAckError(resp.code || 'BACKGROUND_REJECTED', resp.error || 'Background rejected neural request');
              }
            }
          }).catch((err) => {
            if (typeof onAckError === 'function') {
              onAckError('RUNTIME_SEND_ERROR', (err && err.message) || String(err));
            }
          });
        }
        return true;
      } catch (err) {
        if (typeof onAckError === 'function') {
          onAckError('RUNTIME_SEND_ERROR', (err && err.message) || String(err));
        }
        return false;
      }
    }

    function clearPendingDebounce(reasonCode = 'CANCELLED', reasonMsg = 'Superseded') {
      if (!pendingDebounce) return;
      const item = pendingDebounce;
      pendingDebounce = null;
      clearTimeoutFn(item.timer);
      item.reject(makeErr(reasonCode, reasonMsg, { aborted: true }));
    }

    function clearActiveAnalyze(reasonCode = 'CANCELLED', reasonMsg = 'Superseded') {
      if (!activeAnalyze) return;
      const req = activeAnalyze;
      activeAnalyze = null;
      clearTimeoutFn(req.timer);
      if (!req.settled) {
        req.settled = true;
        req.reject(makeErr(reasonCode, reasonMsg, { requestId: req.requestId, aborted: true }));
      }
    }

    function clearActiveInit(err) {
      if (!activeInit) return;
      const cur = activeInit;
      activeInit = null;
      clearTimeoutFn(cur.timer);
      if (cur.retryTimer) clearTimeoutFn(cur.retryTimer);
      if (err) cur.reject(err);
    }

    function handleReadyMessage(msg, data) {
      const msgReqId = msg.requestId ?? data.requestId ?? null;
      if (activeInit && msgReqId && msgReqId !== activeInit.requestId) {
        // Ignore stale ready response belonging to a previous/superseded init request
        return;
      }

      if (data.ready === false) {
        if (data.initError && activeInit) {
          const err = makeErr('INIT_FAILED', String(data.initError));
          ready = false;
          status = 'error';
          lastError = err.message;
          clearActiveInit(err);
          emitStateChange();
        }
        return;
      }

      const activeSpec = getModelSpec(activeModelKey);
      const hashCheck = verifyModelHash(data.modelHash, false, activeModelKey);
      if (!hashCheck.ok) {
        const err = makeErr(hashCheck.code, hashCheck.error);
        ready = false;
        status = 'error';
        lastError = err.message;
        modelMetadata = null;
        clearActiveInit(err);
        emitStateChange();
        return;
      }

      modelMetadata = Object.freeze({
        source: activeSpec.engineSource,
        engineSource: activeSpec.engineSource,
        engineFamily: SOURCE,
        engineLabel: activeSpec.engineLabel,
        modelKey: activeModelKey,
        modelVersion: data.modelVersion || activeSpec.modelVersion,
        modelHash: hashCheck.hash,
        fileSizeBytes: Number(data.fileSizeBytes) || activeSpec.fileSizeBytes,
        numFeat: Number(data.numFeat) || activeSpec.numFeat,
        l1: Number(data.l1) || activeSpec.l1,
        h1: Number(data.h1) || activeSpec.h1,
        h2: Number(data.h2) || activeSpec.h2,
        globalDim: Number(data.globalDim ?? activeSpec.globalDim) || 0,
        policyDim: Number(data.policyDim ?? activeSpec.policyDim) || 0,
        denseBits: Number(data.denseBits) || activeSpec.denseBits,
        policyOrdering: false,
        initMs: Number(data.initMs ?? data.totalInitMs) || 0,
      });
      ready = true;
      lastError = null;
      if (!activeAnalyze) {
        status = 'ready';
      }
      if (activeInit) {
        const cur = activeInit;
        activeInit = null;
        clearTimeoutFn(cur.timer);
        if (cur.retryTimer) clearTimeoutFn(cur.retryTimer);
        cur.resolve({ ...modelMetadata, ready: true });
      }
      emitStateChange();
    }

    function handleResultMessage(msg, data) {
      const msgReqId = msg.requestId ?? data.requestId ?? null;
      if (!activeAnalyze) return;
      if (!msgReqId || msgReqId !== activeAnalyze.requestId) {
        // Strict requestId correlation: drop stale or mismatched responses
        return;
      }

      const req = activeAnalyze;

      if (data.aborted) {
        activeAnalyze = null;
        clearTimeoutFn(req.timer);
        if (!req.settled) {
          req.settled = true;
          if (status === 'analyzing') status = ready ? 'ready' : 'stopped';
          req.reject(makeErr('ABORTED', `Neural analysis aborted (${data.abortReason || 'cancelled'})`, {
            requestId: req.requestId,
            aborted: true,
            abortReason: data.abortReason || 'cancelled',
          }));
          emitStateChange();
        }
        return;
      }

      let normalized;
      try {
        normalized = normalizeNeuralResult(
          { ...data, requestId: msgReqId, modelKey: data.modelKey || activeModelKey },
          req.fen,
          { expectedModelKey: req.modelKey || activeModelKey, strictModelKey: true, filterIllegalRankedMoves: true }
        );
      } catch (normErr) {
        activeAnalyze = null;
        clearTimeoutFn(req.timer);
        if (!req.settled) {
          req.settled = true;
          status = normErr.code === 'MODEL_HASH_MISMATCH' ? 'error' : (ready ? 'ready' : 'error');
          if (normErr.code === 'MODEL_HASH_MISMATCH') {
            ready = false;
            lastError = normErr.message;
          }
          req.reject(normErr);
          emitStateChange();
        }
        return;
      }

      activeAnalyze = null;
      clearTimeoutFn(req.timer);
      if (!req.settled) {
        req.settled = true;
        ready = true;
        status = 'ready';
        lastError = null;
        lastResult = normalized;
        if (!modelMetadata && normalized.modelHash) {
          const normSpec = getModelSpec(normalized.modelKey || activeModelKey);
          modelMetadata = Object.freeze({
            source: normSpec.engineSource,
            engineSource: normSpec.engineSource,
            engineFamily: SOURCE,
            engineLabel: normSpec.engineLabel,
            modelKey: normSpec.modelKey,
            modelVersion: normalized.modelVersion,
            modelHash: normalized.modelHash,
            fileSizeBytes: normSpec.fileSizeBytes,
            numFeat: normSpec.numFeat,
            l1: normSpec.l1,
            h1: normSpec.h1,
            h2: normSpec.h2,
            globalDim: normSpec.globalDim,
            policyDim: normSpec.policyDim,
            denseBits: normSpec.denseBits,
            policyOrdering: false,
            initMs: 0,
          });
        }
        req.resolve(normalized);
        emitStateChange();
      }
    }

    function handleErrorMessage(msg, data) {
      const msgReqId = msg.requestId ?? data.requestId ?? null;
      const errCode = data.code || 'NEURAL_ERROR';
      const errMsg = data.error || data.message || 'Neural engine error';

      if (activeInit && (!msgReqId || msgReqId === activeInit.requestId)) {
        const err = makeErr(errCode, errMsg, { requestId: msgReqId });
        ready = false;
        status = 'error';
        lastError = err.message;
        clearActiveInit(err);
        emitStateChange();
        return;
      }

      if (activeAnalyze && msgReqId && msgReqId === activeAnalyze.requestId) {
        const req = activeAnalyze;
        activeAnalyze = null;
        clearTimeoutFn(req.timer);
        if (!req.settled) {
          req.settled = true;
          if (errCode === 'NOT_INITIALIZED' || errCode === 'WORKER_RESTARTED' || errCode === 'WORKER_CRASHED' || errCode === 'INIT_FAILED') {
            ready = false;
          }
          status = 'error';
          lastError = errMsg;
          req.reject(makeErr(errCode, errMsg, { requestId: msgReqId }));
          emitStateChange();
        }
        return;
      }

      if (!msgReqId) {
        status = 'error';
        lastError = errMsg;
        emitStateChange();
      }
    }

    function handleInboundMessage(message) {
      if (disposed) return;
      const data = (message.data && typeof message.data === 'object') ? message.data : message;
      if (message.type === 'NEURAL_READY') {
        handleReadyMessage(message, data);
      } else if (message.type === 'NEURAL_RESULT') {
        handleResultMessage(message, data);
      } else if (message.type === 'NEURAL_ERROR') {
        handleErrorMessage(message, data);
      }
    }

    function init(opts = {}) {
      if (disposed) {
        return Promise.reject(makeErr('DISPOSED', 'Neural service has been disposed'));
      }
      const requestedKey = normalizeModelKey(opts && (opts.modelVersion || opts.modelKey));
      if (requestedKey && requestedKey !== activeModelKey) {
        clearPendingDebounce('MODEL_SWITCHED', 'Neural model switched');
        clearActiveAnalyze('MODEL_SWITCHED', 'Neural model switched');
        if (activeInit) clearActiveInit(makeErr('MODEL_SWITCHED', 'Neural model switched'));
        activeModelKey = requestedKey;
        ready = false;
        modelMetadata = null;
        lastResult = null;
      }
      const explicitForce = Boolean(opts && opts.force);
      const localMismatch = Boolean(requestedKey && modelMetadata && requestedKey !== modelMetadata.modelKey);
      const forceLocal = explicitForce || localMismatch;
      if (ready && !forceLocal && modelMetadata) {
        return Promise.resolve({ ...modelMetadata, ready: true });
      }
      if (activeInit && !forceLocal) {
        return activeInit.promise;
      }
      if (forceLocal && activeInit) {
        clearActiveInit(makeErr('SUPERSEDED', 'Init superseded by forced reinitialization'));
      }

      status = 'initializing';
      lastError = null;
      emitStateChange();

      const requestId = nextRequestId('neural-init');
      let resolveFn;
      let rejectFn;
      const promise = new Promise((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
      });

      const timer = setTimeoutFn(() => {
        if (!activeInit || activeInit.requestId !== requestId) return;
        const err = makeErr('INIT_TIMEOUT', 'Neural engine initialization timed out', { requestId });
        ready = false;
        status = 'error';
        lastError = err.message;
        clearActiveInit(err);
        emitStateChange();
      }, Number(opts.timeoutMs) || initTimeoutMs);

      const targetVersionAtInit = activeModelKey;
      const initMsg = explicitForce
        ? { type: 'INIT_NEURAL', requestId, modelVersion: targetVersionAtInit, force: true }
        : { type: 'PING_NEURAL', requestId, modelVersion: targetVersionAtInit };
      // Guard multi-tab concurrent init race in offscreen-neural PING_NEURAL / INIT_NEURAL
      const retryTimer = setTimeoutFn(() => {
        if (!activeInit || activeInit.requestId !== requestId || ready || disposed) return;
        sendRuntimeMessage(initMsg);
      }, 1500);

      activeInit = {
        requestId,
        timer,
        retryTimer,
        resolve: resolveFn,
        reject: rejectFn,
        promise,
        mode: explicitForce ? 'init' : 'ping',
      };

      const sent = sendRuntimeMessage(
        initMsg,
        (code, errText) => {
          if (!activeInit || activeInit.requestId !== requestId) return;
          const err = makeErr(code, errText, { requestId });
          ready = false;
          status = 'error';
          lastError = err.message;
          clearActiveInit(err);
          emitStateChange();
        }
      );

      if (!sent && activeInit && activeInit.requestId === requestId) {
        // Error callback already handled synchronously
      }

      return promise;
    }

    async function setModelKey(nextModelKey, opts = {}) {
      const normalized = normalizeModelKey(nextModelKey);
      if (!normalized) {
        throw makeErr('INVALID_MODEL_KEY', `Unsupported neural model key: ${nextModelKey}`);
      }
      const changed = normalized !== activeModelKey;
      if (changed) {
        clearPendingDebounce('MODEL_SWITCHED', 'Neural model switched');
        clearActiveAnalyze('MODEL_SWITCHED', 'Neural model switched');
        if (activeInit) clearActiveInit(makeErr('MODEL_SWITCHED', 'Neural model switched'));
        activeModelKey = normalized;
        ready = false;
        modelMetadata = null;
        lastResult = null;
        lastError = null;
        status = 'idle';
        emitStateChange();
      }
      if (opts.restartNow !== false && (changed || !ready || opts.force)) {
        return init({ modelVersion: normalized, force: true, timeoutMs: opts.timeoutMs });
      }
      return getStatus();
    }

    async function analyze(fen, options = {}) {
      if (disposed) {
        throw makeErr('DISPOSED', 'Neural service has been disposed');
      }
      if (options && (options.policyOrdering === true || options.searchEngine === 'v2c-policy')) {
        throw makeErr('POLICY_ORDERING_FORBIDDEN', 'Live V2-C search enforces policyOrdering = false');
      }
      if (typeof fen !== 'string' || !fen.trim() || fen.length > 256) {
        throw makeErr('INVALID_FEN', 'analyze() requires a valid FEN string (<= 256 chars)');
      }

      const requestedKey = normalizeModelKey(options.modelVersion || options.modelKey);
      if (requestedKey && requestedKey !== activeModelKey) {
        activeModelKey = requestedKey;
        ready = false;
        modelMetadata = null;
      }

      const cleanFen = fen.trim();
      clearPendingDebounce('SUPERSEDED', 'Superseded by immediate analyze() call');
      clearActiveAnalyze('SUPERSEDED', 'Superseded by newer neural analysis request');

      if (!ready) {
        await init({ timeoutMs: options.initTimeoutMs, modelVersion: activeModelKey });
      }
      if (disposed) {
        throw makeErr('DISPOSED', 'Neural service has been disposed');
      }

      const spec = getModelSpec(activeModelKey);
      const isV2C = activeModelKey === 'v2c';
      const multiPV = (options.multiPV !== null && Number.isFinite(Number(options.multiPV)) && Number(options.multiPV) >= 1)
        ? Math.floor(Number(options.multiPV))
        : spec.defaults.multiPV;
      const quiescenceDepth = Number.isFinite(Number(options.quiescenceDepth))
        ? Math.max(0, Math.min(6, Math.floor(Number(options.quiescenceDepth))))
        : spec.defaults.quiescenceDepth;
      const nodeLimit = Number.isFinite(Number(options.nodeLimit)) && Number(options.nodeLimit) >= 1
        ? Math.floor(Number(options.nodeLimit))
        : spec.defaults.nodeLimit;

      const requestId = nextRequestId('neural-an');
      status = 'analyzing';
      lastError = null;
      emitStateChange();

      return new Promise((resolve, reject) => {
        const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
          ? Number(options.timeoutMs)
          : analyzeTimeoutMs;

        const timer = setTimeoutFn(() => {
          if (!activeAnalyze || activeAnalyze.requestId !== requestId) return;
          const req = activeAnalyze;
          activeAnalyze = null;
          req.settled = true;
          sendRuntimeMessage({
            type: 'STOP_NEURAL',
            requestId: nextRequestId('neural-stop'),
            targetRequestId: requestId,
          });
          status = 'error';
          lastError = 'Neural analysis timed out';
          emitStateChange();
          reject(makeErr('TIMEOUT', lastError, { requestId }));
        }, timeoutMs);

        activeAnalyze = {
          requestId,
          fen: cleanFen,
          fenKey: fenPositionKey(cleanFen),
          modelKey: activeModelKey,
          timer,
          resolve,
          reject,
          settled: false,
        };

        const payload = {
          type: 'ANALYZE_NEURAL',
          requestId,
          modelVersion: activeModelKey,
          fen: cleanFen,
          quiescenceDepth,
          multiPV,
          nodeLimit,
          policyOrdering: false,
        };
        if (isV2C) {
          payload.maxDepth = Number.isFinite(Number(options.maxDepth))
            ? Math.max(1, Math.min(16, Math.floor(Number(options.maxDepth))))
            : spec.defaults.maxDepth;
          payload.maxTimeMs = Number.isFinite(Number(options.maxTimeMs))
            ? Math.max(1, Math.min(5000, Number(options.maxTimeMs)))
            : spec.defaults.maxTimeMs;
          payload.maxPly = Number.isFinite(Number(options.maxPly))
            ? Math.max(8, Math.min(64, Math.floor(Number(options.maxPly))))
            : spec.defaults.maxPly;
          payload.useTT = options.useTT !== undefined ? Boolean(options.useTT) : spec.defaults.useTT;
          payload.useAlphaBeta = options.useAlphaBeta !== undefined ? Boolean(options.useAlphaBeta) : spec.defaults.useAlphaBeta;
          payload.useMoveOrdering = options.useMoveOrdering !== undefined ? Boolean(options.useMoveOrdering) : spec.defaults.useMoveOrdering;
          payload.clearTT = Boolean(options.clearTT);
          payload.useCheckExtensions = options.useCheckExtensions !== undefined ? Boolean(options.useCheckExtensions) : spec.defaults.useCheckExtensions;
          payload.quietChecksInQ = Number.isFinite(Number(options.quietChecksInQ))
            ? Math.max(0, Math.min(2, Math.floor(Number(options.quietChecksInQ))))
            : spec.defaults.quietChecksInQ;
          payload.maxCheckExtensions = Number.isFinite(Number(options.maxCheckExtensions))
            ? Math.max(0, Math.min(4, Math.floor(Number(options.maxCheckExtensions))))
            : spec.defaults.maxCheckExtensions;
          payload.includePolicyHints = options.includePolicyHints !== undefined
            ? Boolean(options.includePolicyHints)
            : spec.defaults.includePolicyHints;
        } else {
          payload.searchDepth = Number.isFinite(Number(options.searchDepth))
            ? Math.max(1, Math.min(6, Math.floor(Number(options.searchDepth))))
            : spec.defaults.searchDepth;
          payload.exactRootRanking = options.exactRootRanking !== undefined ? Boolean(options.exactRootRanking) : spec.defaults.exactRootRanking;
          payload.useAlphaBeta = options.useAlphaBeta !== undefined ? Boolean(options.useAlphaBeta) : spec.defaults.useAlphaBeta;
        }
        if (Array.isArray(options.historyKeys)) {
          payload.historyKeys = options.historyKeys.filter((k) => typeof k === 'string');
        }

        sendRuntimeMessage(payload, (code, errText) => {
          if (!activeAnalyze || activeAnalyze.requestId !== requestId) return;
          const req = activeAnalyze;
          activeAnalyze = null;
          clearTimeoutFn(req.timer);
          if (!req.settled) {
            req.settled = true;
            status = 'error';
            lastError = errText;
            emitStateChange();
            reject(makeErr(code, errText, { requestId }));
          }
        });
      });
    }

    function analyzeDebounced(fen, options = {}) {
      if (disposed) {
        return Promise.reject(makeErr('DISPOSED', 'Neural service has been disposed'));
      }
      const waitMs = Number.isFinite(Number(options.debounceMs))
        ? Math.max(0, Number(options.debounceMs))
        : defaultDebounceMs;
      if (waitMs === 0) {
        return analyze(fen, options);
      }

      clearPendingDebounce('SUPERSEDED', 'Superseded by newer debounced request');

      return new Promise((resolve, reject) => {
        const timer = setTimeoutFn(() => {
          pendingDebounce = null;
          analyze(fen, options).then(resolve, reject);
        }, waitMs);

        pendingDebounce = { timer, fen, options, resolve, reject };
      });
    }

    function stop(targetRequestId = null) {
      clearPendingDebounce('STOPPED', 'Stopped before dispatch');
      const reqIdToStop = targetRequestId || (activeAnalyze ? activeAnalyze.requestId : null);
      if (activeAnalyze && (!targetRequestId || activeAnalyze.requestId === targetRequestId)) {
        clearActiveAnalyze('STOPPED', 'Stopped by user');
      }
      status = ready ? 'stopped' : 'idle';
      emitStateChange();

      const msg = {
        type: 'STOP_NEURAL',
        requestId: nextRequestId('neural-stop'),
      };
      if (reqIdToStop) {
        msg.targetRequestId = reqIdToStop;
      }
      sendRuntimeMessage(msg);
      return reqIdToStop;
    }

    function restart() {
      if (disposed) {
        return Promise.reject(makeErr('DISPOSED', 'Neural service has been disposed'));
      }
      clearPendingDebounce('RESTARTED', 'Neural worker restarted');
      clearActiveAnalyze('RESTARTED', 'Neural worker restarted');
      clearActiveInit(makeErr('RESTARTED', 'Neural worker restarted'));

      ready = false;
      modelMetadata = null;
      lastError = null;
      status = 'initializing';
      emitStateChange();

      const requestId = nextRequestId('neural-restart');
      let resolveFn;
      let rejectFn;
      const promise = new Promise((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
      });

      const timer = setTimeoutFn(() => {
        if (!activeInit || activeInit.requestId !== requestId) return;
        const err = makeErr('RESTART_TIMEOUT', 'Neural engine restart timed out', { requestId });
        ready = false;
        status = 'error';
        lastError = err.message;
        clearActiveInit(err);
        emitStateChange();
      }, initTimeoutMs);

      activeInit = {
        requestId,
        timer,
        retryTimer: null,
        resolve: resolveFn,
        reject: rejectFn,
        promise,
        mode: 'restart',
      };

      sendRuntimeMessage(
        { type: 'RESTART_NEURAL', requestId, modelVersion: activeModelKey, hard: true },
        (code, errText) => {
          if (!activeInit || activeInit.requestId !== requestId) return;
          const err = makeErr(code, errText, { requestId });
          ready = false;
          status = 'error';
          lastError = err.message;
          clearActiveInit(err);
          emitStateChange();
        }
      );

      return promise;
    }

    function getStatus() {
      const spec = getModelSpec(activeModelKey);
      return {
        source: spec.engineSource,
        engineSource: spec.engineSource,
        engineFamily: SOURCE,
        engineLabel: spec.engineLabel,
        modelKey: activeModelKey,
        status,
        ready,
        disposed,
        policyOrdering: false,
        approvedModelHash: spec.modelHash,
        modelVersion: modelMetadata ? modelMetadata.modelVersion : spec.modelVersion,
        modelHash: modelMetadata ? modelMetadata.modelHash : null,
        modelMetadata,
        activeRequestId: activeAnalyze ? activeAnalyze.requestId : null,
        lastError,
        lastResult,
      };
    }

    function getModelMetadata() {
      return modelMetadata;
    }

    function isReady() {
      return ready && !disposed;
    }

    function subscribe(fn) {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      return () => listeners.delete(fn);
    }

    function attachRuntime(customRuntime) {
      injectedRuntime = customRuntime || null;
      if (listenerAttachedRuntime && listenerAttachedRuntime !== resolveRuntime()) {
        detachRuntimeListener();
      }
      if (!disposed) {
        ensureListenerAttached();
      }
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      clearPendingDebounce('DISPOSED', 'Neural service disposed');
      clearActiveAnalyze('DISPOSED', 'Neural service disposed');
      clearActiveInit(makeErr('DISPOSED', 'Neural service disposed'));
      detachRuntimeListener();
      listeners.clear();
      ready = false;
      status = 'disposed';
    }

    return {
      SOURCE,
      ENGINE_LABEL,
      APPROVED_MODEL_HASH,
      APPROVED_MODEL_VERSION,
      APPROVED_V2C_MODEL_HASH,
      APPROVED_V2C_MODEL_VERSION,
      APPROVED_MODELS,
      DEFAULT_MODEL_KEY,
      DEFAULT_OPTIONS,
      DEFAULT_V2C_OPTIONS,
      init,
      setModelKey,
      getModelKey: () => activeModelKey,
      getModelSpec,
      analyze,
      analyzeDebounced,
      stop,
      restart,
      isReady,
      getStatus,
      getModelMetadata,
      getLastResult: () => lastResult,
      subscribe,
      attachRuntime,
      dispose,
    };
  }

  const defaultService = createNeuralService();

  const api = {
    ...defaultService,
    createNeuralService,
    normalizeNeuralResult,
    normalizeModelKey,
    getModelSpec,
    isApprovedNeuralSource,
    stmCpToWhiteUiScore,
    flipCpToWhite,
    flipWdlToWhite,
    formatDepthBadge,
    formatWdlSummary,
    verifyModelHash,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  const ns = (global.__chessio = global.__chessio || { modules: {} });
  ns.neural = api;
})(typeof window !== 'undefined' ? window : globalThis);
