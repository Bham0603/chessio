// =============================================================================
// src/engine/advanced-analysis.js — Chessio Advanced Analysis Core
// =============================================================================
// Exposed on window.__chessio.analysis.
// Provides:
//   - Position analysis LRU cache (avoids duplicate Stockfish searches)
//   - Curated offline ECO Opening identification & Phase classification
//   - Opening, Middlegame, and Endgame structural insights (passed pawns,
//     development, center control, king activity, endgame classification)
//   - Move-by-move accuracy, ACPL, move classification & Evaluation Graph data
//   - Variation Exploration history tree & Position Comparison helper
// Zero external dependencies; 100% offline.
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  const PIECE_CP = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };

  const ENGINE_SOURCES = Object.freeze({
    STOCKFISH: 'stockfish',
    NEURAL: 'chessio-neural',
    NEURAL_V1: 'chessio-neural-v1',
    NEURAL_V2C: 'chessio-neural-v2c',
    HUMAN: 'human',
    UNKNOWN: 'unknown',
  });

  const ENGINE_LABELS = Object.freeze({
    [ENGINE_SOURCES.STOCKFISH]: 'Stockfish',
    [ENGINE_SOURCES.NEURAL]: 'Chessio Neural',
    [ENGINE_SOURCES.NEURAL_V1]: 'Chessio Neural V1',
    [ENGINE_SOURCES.NEURAL_V2C]: 'Chessio Neural V2-C',
    [ENGINE_SOURCES.HUMAN]: 'Human Mode',
    [ENGINE_SOURCES.UNKNOWN]: 'Unknown',
  });

  function isNeuralSource(src) {
    return src === ENGINE_SOURCES.NEURAL || src === ENGINE_SOURCES.NEURAL_V1 || src === ENGINE_SOURCES.NEURAL_V2C;
  }

  function sanitizeEngineSource(rawSource) {
    if (rawSource === ENGINE_SOURCES.STOCKFISH) return ENGINE_SOURCES.STOCKFISH;
    if (rawSource === ENGINE_SOURCES.NEURAL_V2C) return ENGINE_SOURCES.NEURAL_V2C;
    if (rawSource === ENGINE_SOURCES.NEURAL_V1) return ENGINE_SOURCES.NEURAL_V1;
    if (rawSource === ENGINE_SOURCES.NEURAL) return ENGINE_SOURCES.NEURAL;
    if (rawSource === ENGINE_SOURCES.HUMAN) return ENGINE_SOURCES.HUMAN;
    return ENGINE_SOURCES.UNKNOWN;
  }

  function isNeuralPayload(entry) {
    if (!entry || typeof entry !== 'object') return false;
    return (
      isNeuralSource(entry.engineSource) ||
      isNeuralSource(entry.source) ||
      Boolean(entry.provenance && isNeuralSource(entry.provenance.engineSource))
    );
  }

  function createProvenance(input = {}) {
    const rawSource = input.engineSource || input.source || (input.provenance && input.provenance.engineSource);
    const engineSource = sanitizeEngineSource(rawSource);
    const isNeuralSrc = isNeuralSource(engineSource);
    const fen = typeof input.fen === 'string' ? input.fen.trim() : '';
    const positionKey = input.positionKey || (fen ? positionCoreKey(fen) : '');
    const turnBlack = fen ? (fen.split(/\s+/)[1] === 'b') : false;

    let evalWhiteCp = (typeof input.evaluationWhiteCp === 'number' && Number.isFinite(input.evaluationWhiteCp))
      ? Math.round(input.evaluationWhiteCp)
      : null;
    if (evalWhiteCp === null && input.whiteScore && typeof input.whiteScore.value === 'number') {
      evalWhiteCp = Math.round(scoreToWhiteCP(input.whiteScore));
    } else if (evalWhiteCp === null && Array.isArray(input.lines) && input.lines[0] && input.lines[0].score) {
      evalWhiteCp = Math.round(scoreToWhiteCP(input.lines[0].score));
    }

    let evalStmCp = (typeof input.evaluationStmCp === 'number' && Number.isFinite(input.evaluationStmCp))
      ? Math.round(input.evaluationStmCp)
      : null;
    if (evalStmCp === null && evalWhiteCp !== null && fen) {
      evalStmCp = turnBlack ? -evalWhiteCp : evalWhiteCp;
    }

    const wdlStm = input.wdl || input.wdlStm || null;
    const wdlWhite = input.wdlWhite || null;

    return {
      engineSource,
      engineLabel: ENGINE_LABELS[engineSource] || ENGINE_LABELS[ENGINE_SOURCES.UNKNOWN],
      modelKey: isNeuralSrc ? (input.modelKey || (engineSource === ENGINE_SOURCES.NEURAL_V2C ? 'v2c' : (engineSource === ENGINE_SOURCES.NEURAL_V1 ? 'v1' : null))) : null,
      modelVersion: isNeuralSrc ? (input.modelVersion || null) : null,
      modelHash: isNeuralSrc && input.modelHash ? String(input.modelHash).toLowerCase() : null,
      policyOrdering: isNeuralSrc ? false : undefined,
      fen,
      positionKey,
      evaluationWhiteCp: evalWhiteCp,
      evaluationStmCp: evalStmCp,
      scorePerspective: 'white',
      wdl: wdlStm ? { win: Number(wdlStm.win) || 0, draw: Number(wdlStm.draw) || 0, loss: Number(wdlStm.loss) || 0 } : null,
      wdlWhite: wdlWhite ? { win: Number(wdlWhite.win) || 0, draw: Number(wdlWhite.draw) || 0, loss: Number(wdlWhite.loss) || 0 } : null,
      searchDepth: typeof input.searchDepth === 'number' ? input.searchDepth : (typeof input.depth === 'number' ? input.depth : (input.lines?.[0]?.depth ?? null)),
      quiescenceDepth: isNeuralSrc && typeof input.quiescenceDepth === 'number' ? input.quiescenceDepth : null,
      requestId: input.requestId ?? null,
      timestamp: typeof input.timestamp === 'number' ? input.timestamp : Date.now(),
    };
  }

  function normalizeProvenance(raw) {
    if (!raw || typeof raw !== 'object') {
      return createProvenance({ engineSource: ENGINE_SOURCES.UNKNOWN });
    }
    if (raw.provenance && typeof raw.provenance === 'object') {
      return createProvenance({ ...raw, ...raw.provenance, fen: raw.fen || raw.provenance.fen });
    }
    return createProvenance(raw);
  }

  // Compact offline ECO opening book matched longest-prefix first by SAN sequence
  const OPENING_BOOK = [
    { eco: 'C65', name: 'Ruy Lopez: Berlin Defense', moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'Nf6'] },
    { eco: 'C70', name: 'Ruy Lopez: Morphy Defense', moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6'] },
    { eco: 'C60', name: 'Ruy Lopez (Spanish Opening)', moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5'] },
    { eco: 'C55', name: 'Italian Game: Two Knights Defense', moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6'] },
    { eco: 'C53', name: 'Italian Game: Giuoco Piano', moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5'] },
    { eco: 'C50', name: 'Italian Game', moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4'] },
    { eco: 'C45', name: 'Scotch Game', moves: ['e4', 'e5', 'Nf3', 'Nc6', 'd4'] },
    { eco: 'C42', name: 'Petrov Defense', moves: ['e4', 'e5', 'Nf3', 'Nf6'] },
    { eco: 'C41', name: 'Philidor Defense', moves: ['e4', 'e5', 'Nf3', 'd6'] },
    { eco: 'C30', name: "King's Gambit", moves: ['e4', 'e5', 'f4'] },
    { eco: 'C25', name: 'Vienna Game', moves: ['e4', 'e5', 'Nc3'] },
    { eco: 'C20', name: "King's Pawn Game", moves: ['e4', 'e5'] },
    { eco: 'B90', name: 'Sicilian Defense: Najdorf', moves: ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6'] },
    { eco: 'B70', name: 'Sicilian Defense: Dragon', moves: ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'g6'] },
    { eco: 'B33', name: 'Sicilian Defense: Sveshnikov', moves: ['e4', 'c5', 'Nf3', 'Nc6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'e5'] },
    { eco: 'B22', name: 'Sicilian Defense: Alapin', moves: ['e4', 'c5', 'c3'] },
    { eco: 'B23', name: 'Sicilian Defense: Closed', moves: ['e4', 'c5', 'Nc3'] },
    { eco: 'B20', name: 'Sicilian Defense', moves: ['e4', 'c5'] },
    { eco: 'C02', name: 'French Defense: Advance Variation', moves: ['e4', 'e6', 'd4', 'd5', 'e5'] },
    { eco: 'C00', name: 'French Defense', moves: ['e4', 'e6'] },
    { eco: 'B12', name: 'Caro-Kann Defense: Advance', moves: ['e4', 'c6', 'd4', 'd5', 'e5'] },
    { eco: 'B10', name: 'Caro-Kann Defense', moves: ['e4', 'c6'] },
    { eco: 'B01', name: 'Scandinavian Defense', moves: ['e4', 'd5'] },
    { eco: 'B07', name: 'Pirc Defense', moves: ['e4', 'd6', 'd4', 'Nf6'] },
    { eco: 'B02', name: "Alekhine's Defense", moves: ['e4', 'Nf6'] },
    { eco: 'D30', name: "Queen's Gambit Declined", moves: ['d4', 'd5', 'c4', 'e6'] },
    { eco: 'D10', name: 'Slav Defense', moves: ['d4', 'd5', 'c4', 'c6'] },
    { eco: 'D20', name: "Queen's Gambit Accepted", moves: ['d4', 'd5', 'c4', 'dxc4'] },
    { eco: 'D06', name: "Queen's Gambit", moves: ['d4', 'd5', 'c4'] },
    { eco: 'D02', name: 'London System', moves: ['d4', 'd5', 'Nf3', 'Nf6', 'Bf4'] },
    { eco: 'D00', name: 'London System', moves: ['d4', 'd5', 'Bf4'] },
    { eco: 'E60', name: "King's Indian Defense", moves: ['d4', 'Nf6', 'c4', 'g6', 'Nc3', 'Bg7'] },
    { eco: 'D80', name: 'Grunfeld Defense', moves: ['d4', 'Nf6', 'c4', 'g6', 'Nc3', 'd5'] },
    { eco: 'E20', name: 'Nimzo-Indian Defense', moves: ['d4', 'Nf6', 'c4', 'e6', 'Nc3', 'Bb4'] },
    { eco: 'E12', name: "Queen's Indian Defense", moves: ['d4', 'Nf6', 'c4', 'e6', 'Nf3', 'b6'] },
    { eco: 'A57', name: 'Benko Gambit', moves: ['d4', 'Nf6', 'c4', 'c5', 'd5', 'b5'] },
    { eco: 'A80', name: 'Dutch Defense', moves: ['d4', 'f5'] },
    { eco: 'A45', name: 'Indian Defense', moves: ['d4', 'Nf6'] },
    { eco: 'A40', name: "Queen's Pawn Opening", moves: ['d4'] },
    { eco: 'A20', name: 'English Opening: Reversed Sicilian', moves: ['c4', 'e5'] },
    { eco: 'A10', name: 'English Opening', moves: ['c4'] },
    { eco: 'A04', name: 'Reti Opening', moves: ['Nf3', 'd5', 'c4'] },
    { eco: 'A06', name: 'Reti Opening', moves: ['Nf3'] },
    { eco: 'A00', name: 'Bird Opening', moves: ['f4'] },
  ];

  // Fallback FEN placement signatures -> opening name (when no move list is available)
  const OPENING_FENS = {
    'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b': { eco: 'B00', name: "King's Pawn Opening (1. e4)" },
    'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b': { eco: 'A40', name: "Queen's Pawn Opening (1. d4)" },
    'rnbqkbnr/pppppppp/8/8/2P5/8/PP1PPPPP/RNBQKBNR b': { eco: 'A10', name: 'English Opening (1. c4)' },
    'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b': { eco: 'C40', name: "King's Knight Opening" },
    'r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R b': { eco: 'C60', name: 'Ruy Lopez' },
    'r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R b': { eco: 'C50', name: 'Italian Game' },
    'rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w': { eco: 'B20', name: 'Sicilian Defense' },
    'rnbqkbnr/pppp1ppp/4p3/8/4P3/8/PPPP1PPP/RNBQKBNR w': { eco: 'C00', name: 'French Defense' },
    'rnbqkbnr/pp1ppppp/2p5/8/4P3/8/PPPP1PPP/RNBQKBNR w': { eco: 'B10', name: 'Caro-Kann Defense' },
    'rnbqkbnr/ppp1pppp/8/3p4/2PP4/8/PP2PPPP/RNBQKBNR b': { eco: 'D06', name: "Queen's Gambit" },
  };

  function positionCoreKey(fen) {
    if (!fen || typeof fen !== 'string') return '';
    const parts = fen.trim().split(/\s+/);
    return `${parts[0] || ''} ${parts[1] || 'w'} ${parts[2] || '-'} ${parts[3] || '-'}`;
  }

  function normalizeCacheKey(fen, opts = {}) {
    const core = positionCoreKey(fen);
    const elo = opts.elo || 3600;
    const depth = opts.depth || 18;
    const multiPV = opts.multiPV || 3;
    return `${core}|${elo}|${depth}|${multiPV}`;
  }

  function normalizeNeuralCacheKey(fen, opts = {}) {
    const core = positionCoreKey(fen);
    const modelHash = String(opts.modelHash || 'none').toLowerCase();
    const modelVersion = String(opts.modelVersion || 'CHNN-v1');
    const modelKey = String(opts.modelKey || (String(modelVersion).startsWith('CHN2') ? 'v2c' : 'v1'));
    const searchDepth = Number.isFinite(Number(opts.searchDepth)) ? Number(opts.searchDepth) : 1;
    const quiescenceDepth = Number.isFinite(Number(opts.quiescenceDepth)) ? Number(opts.quiescenceDepth) : 2;
    const maxTimeMs = Number.isFinite(Number(opts.maxTimeMs)) ? Number(opts.maxTimeMs) : 0;
    const multiPV = Number.isFinite(Number(opts.multiPV)) ? Number(opts.multiPV) : 3;
    const nodeLimit = Number.isFinite(Number(opts.nodeLimit)) ? Number(opts.nodeLimit) : 25000;
    const po = opts.policyOrdering ? 1 : 0;
    const exactRoot = opts.exactRootRanking !== false ? 1 : 0;
    const useAB = opts.useAlphaBeta !== false ? 1 : 0;
    return `${core}|${modelKey}|${modelHash}|${modelVersion}|d${searchDepth}q${quiescenceDepth}|t${maxTimeMs}|mpv${multiPV}|n${nodeLimit}|po${po}|e${exactRoot}ab${useAB}`;
  }

  /**
   * Bounded LRU evaluation cache strictly for Stockfish results.
   * Explicitly rejects Neural / non-Stockfish results on both write and read.
   */
  function createEvalCache(maxEntries = 128) {
    const map = new Map();

    function isValidStockfishEntry(entry) {
      return !!(entry && entry.engineSource === ENGINE_SOURCES.STOCKFISH && entry.result && !isNeuralPayload(entry.result));
    }

    function getExact(fen, opts = {}) {
      const key = normalizeCacheKey(fen, opts);
      if (!map.has(key)) return null;
      const val = map.get(key);
      if (!isValidStockfishEntry(val)) {
        map.delete(key);
        return null;
      }
      map.delete(key);
      map.set(key, val);
      return val;
    }

    function lookupBestAvailable(fen, opts = {}) {
      const exact = getExact(fen, opts);
      if (exact) return exact;

      const core = positionCoreKey(fen);
      const reqElo = opts.elo || 3600;
      const minDepth = opts.depth || 18;
      const minMultiPV = opts.multiPV || 3;

      let best = null;
      for (const [, entry] of map) {
        if (!isValidStockfishEntry(entry)) continue;
        if (entry.core !== core) continue;
        if (entry.elo !== reqElo) continue;
        if (entry.depth >= minDepth && entry.multiPV >= minMultiPV) {
          if (!best || entry.depth > best.depth) {
            best = entry;
          }
        }
      }
      return best;
    }

    function getByFenAny(fen) {
      const core = positionCoreKey(fen);
      let best = null;
      for (const [, entry] of map) {
        if (!isValidStockfishEntry(entry)) continue;
        if (entry.core !== core) continue;
        if (!best || entry.depth > best.depth) best = entry;
      }
      return best;
    }

    function set(fen, opts = {}, result) {
      if (!fen || !result) return false;
      if (isNeuralPayload(result) || opts.engineSource === ENGINE_SOURCES.NEURAL) {
        // Strict isolation: never store Chessio Neural evaluations in Stockfish cache
        return false;
      }
      if (result.engineSource && result.engineSource !== ENGINE_SOURCES.STOCKFISH) {
        return false;
      }
      const core = positionCoreKey(fen);
      const timestamp = Date.now();
      const provenance = createProvenance({
        engineSource: ENGINE_SOURCES.STOCKFISH,
        fen,
        positionKey: core,
        depth: opts.depth || (result.lines?.[0]?.depth) || 18,
        lines: result.lines,
        requestId: result.requestId ?? opts.requestId ?? null,
        timestamp,
      });
      const storedResult = {
        ...result,
        engineSource: ENGINE_SOURCES.STOCKFISH,
        engineLabel: ENGINE_LABELS[ENGINE_SOURCES.STOCKFISH],
        scorePerspective: 'white',
        provenance,
      };
      const entry = {
        core,
        engineSource: ENGINE_SOURCES.STOCKFISH,
        provenance,
        elo: opts.elo || 3600,
        depth: provenance.searchDepth ?? 18,
        multiPV: opts.multiPV || result.multiPV || (result.lines ? result.lines.length : 3),
        result: storedResult,
        timestamp,
      };
      const key = normalizeCacheKey(fen, entry);
      if (map.has(key)) map.delete(key);
      map.set(key, entry);
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
      return true;
    }

    function clear() {
      map.clear();
    }

    return {
      engineSource: ENGINE_SOURCES.STOCKFISH,
      getExact,
      lookupBestAvailable,
      getByFenAny,
      set,
      clear,
      size: () => map.size,
    };
  }

  /**
   * Isolated LRU + TTL cache strictly for Chessio Neural Mode results.
   * Distinguishes position, model hash/version, and search configuration.
   */
  function createNeuralEvalCache(options = {}) {
    const maxEntries = Math.max(1, Number(options.maxEntries) || 128);
    const defaultTtlMs = options.ttlMs === 0 ? 0 : (Number(options.ttlMs) || (30 * 60 * 1000));
    const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
    const map = new Map();

    function isExpired(entry, nowMs) {
      if (!defaultTtlMs || defaultTtlMs <= 0) return false;
      return (nowMs - entry.timestamp) > defaultTtlMs;
    }

    function isValidNeuralEntry(entry, nowMs) {
      if (!entry || !isNeuralSource(entry.engineSource) || !entry.result) return false;
      if (!entry.modelHash || isExpired(entry, nowMs)) return false;
      return true;
    }

    function pruneExpired(nowMs = nowFn()) {
      for (const [k, entry] of map) {
        if (!isValidNeuralEntry(entry, nowMs)) map.delete(k);
      }
    }

    function getExact(fen, opts = {}) {
      const nowMs = nowFn();
      const key = normalizeNeuralCacheKey(fen, opts);
      if (!map.has(key)) return null;
      const entry = map.get(key);
      if (!isValidNeuralEntry(entry, nowMs)) {
        map.delete(key);
        return null;
      }
      map.delete(key);
      map.set(key, entry);
      return entry;
    }

    function lookup(fen, opts = {}) {
      const exact = getExact(fen, opts);
      if (exact) return exact;

      const nowMs = nowFn();
      const core = positionCoreKey(fen);
      const reqHash = opts.modelHash ? String(opts.modelHash).toLowerCase() : null;
      const reqVer = opts.modelVersion || null;
      const reqSrc = isNeuralSource(opts.engineSource) ? opts.engineSource : null;
      const reqMultiPV = Number.isFinite(Number(opts.multiPV)) ? Number(opts.multiPV) : 1;
      const reqDepth = Number.isFinite(Number(opts.searchDepth)) ? Number(opts.searchDepth) : null;
      const reqQDepth = Number.isFinite(Number(opts.quiescenceDepth)) ? Number(opts.quiescenceDepth) : null;

      let best = null;
      for (const [k, entry] of map) {
        if (!isValidNeuralEntry(entry, nowMs)) {
          map.delete(k);
          continue;
        }
        if (entry.core !== core) continue;
        if (reqHash && entry.modelHash !== reqHash) continue;
        if (reqVer && entry.modelVersion !== reqVer) continue;
        if (reqSrc && entry.engineSource !== reqSrc) continue;
        if (opts.maxTimeMs > 0 && entry.maxTimeMs !== opts.maxTimeMs) continue;
        if (reqDepth !== null && entry.searchDepth !== reqDepth) continue;
        if (reqQDepth !== null && entry.quiescenceDepth !== reqQDepth) continue;
        if ((entry.multiPV || 1) < reqMultiPV) continue;
        if (!best || entry.effectiveDepth > best.effectiveDepth || entry.timestamp > best.timestamp) {
          best = entry;
        }
      }
      return best;
    }

    function getByFenAny(fen, opts = {}) {
      const nowMs = nowFn();
      const core = positionCoreKey(fen);
      const reqHash = opts.modelHash ? String(opts.modelHash).toLowerCase() : null;
      const reqSrc = isNeuralSource(opts.engineSource) ? opts.engineSource : null;
      let best = null;
      for (const [k, entry] of map) {
        if (!isValidNeuralEntry(entry, nowMs)) {
          map.delete(k);
          continue;
        }
        if (entry.core !== core) continue;
        if (reqHash && entry.modelHash !== reqHash) continue;
        if (reqSrc && entry.engineSource !== reqSrc) continue;
        if (opts.minTimeMs > 0 && (entry.maxTimeMs || 0) < opts.minTimeMs) continue;
        if (!best || entry.effectiveDepth > best.effectiveDepth || entry.timestamp > best.timestamp) {
          best = entry;
        }
      }
      return best;
    }

    function set(fen, opts = {}, result) {
      if (!fen || !result) return false;
      const rawSrc = result.engineSource || result.source || opts.engineSource;
      if (!isNeuralSource(rawSrc)) return false;
      const src = sanitizeEngineSource(rawSrc);
      const modelHash = String(result.modelHash || opts.modelHash || '').trim().toLowerCase();
      if (!modelHash) return false;
      const modelVersion = String(result.modelVersion || opts.modelVersion || (src === ENGINE_SOURCES.NEURAL_V2C ? 'CHN2-v2-L384-H64x64-G26-P48-i8' : 'CHNN-v1'));
      const modelKey = result.modelKey || opts.modelKey || (src === ENGINE_SOURCES.NEURAL_V2C || modelVersion.startsWith('CHN2') ? 'v2c' : 'v1');

      const core = positionCoreKey(fen);
      const searchDepth = Number.isFinite(Number(result.searchDepth ?? opts.searchDepth)) ? Number(result.searchDepth ?? opts.searchDepth) : 1;
      const quiescenceDepth = Number.isFinite(Number(result.quiescenceDepth ?? opts.quiescenceDepth)) ? Number(result.quiescenceDepth ?? opts.quiescenceDepth) : 2;
      const maxTimeMs = Number.isFinite(Number(opts.maxTimeMs)) ? Number(opts.maxTimeMs) : 0;
      const multiPV = Number.isFinite(Number(opts.multiPV ?? result.multiPV ?? result.rankedMoves?.length))
        ? Number(opts.multiPV ?? result.multiPV ?? result.rankedMoves?.length)
        : 3;
      const nodeLimit = Number.isFinite(Number(opts.nodeLimit)) ? Number(opts.nodeLimit) : 25000;
      const exactRootRanking = opts.exactRootRanking !== false;
      const useAlphaBeta = opts.useAlphaBeta !== false;
      const timestamp = nowFn();

      const provenance = createProvenance({
        engineSource: src,
        modelKey,
        modelVersion,
        modelHash,
        fen,
        positionKey: core,
        evaluationWhiteCp: result.evaluationWhiteCp ?? result.evaluationCp,
        evaluationStmCp: result.evaluationStmCp,
        whiteScore: result.whiteScore,
        wdl: result.wdlStm || result.wdl,
        wdlWhite: result.wdlWhite,
        searchDepth,
        quiescenceDepth,
        requestId: result.requestId ?? opts.requestId ?? null,
        timestamp,
      });

      const storedResult = {
        ...result,
        source: src,
        engineSource: src,
        engineFamily: ENGINE_SOURCES.NEURAL,
        engineLabel: ENGINE_LABELS[src] || ENGINE_LABELS[ENGINE_SOURCES.NEURAL],
        modelKey,
        modelVersion,
        modelHash,
        policyOrdering: false,
        scorePerspective: 'white',
        provenance,
      };

      const key = normalizeNeuralCacheKey(fen, {
        modelKey,
        modelHash,
        modelVersion,
        searchDepth,
        quiescenceDepth,
        maxTimeMs,
        multiPV,
        nodeLimit,
        policyOrdering: false,
        exactRootRanking,
        useAlphaBeta,
      });
      const entry = {
        key,
        fen,
        core,
        engineSource: src,
        engineFamily: ENGINE_SOURCES.NEURAL,
        engineLabel: ENGINE_LABELS[src] || ENGINE_LABELS[ENGINE_SOURCES.NEURAL],
        modelKey,
        modelVersion,
        modelHash,
        policyOrdering: false,
        scorePerspective: 'white',
        evaluationWhiteCp: provenance.evaluationWhiteCp,
        evaluationStmCp: provenance.evaluationStmCp,
        wdl: provenance.wdl,
        wdlWhite: provenance.wdlWhite,
        rankedMoves: Array.isArray(storedResult.rankedMoves) ? storedResult.rankedMoves : [],
        maxTimeMs,
        searchDepth,
        quiescenceDepth,
        effectiveDepth: searchDepth + quiescenceDepth,
        multiPV,
        nodeLimit,
        result: storedResult,
        provenance,
        timestamp,
      };

      pruneExpired(timestamp);
      if (map.has(key)) map.delete(key);
      map.set(key, entry);
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
      return true;
    }

    function invalidatePosition(fen) {
      const core = positionCoreKey(fen);
      let removed = 0;
      for (const [k, entry] of map) {
        if (entry.core === core) {
          map.delete(k);
          removed++;
        }
      }
      return removed;
    }

    function invalidateModel(modelHashOrVersion) {
      const needle = String(modelHashOrVersion || '').trim().toLowerCase();
      if (!needle) return 0;
      let removed = 0;
      for (const [k, entry] of map) {
        if (entry.modelHash === needle || entry.modelVersion.toLowerCase() === needle) {
          map.delete(k);
          removed++;
        }
      }
      return removed;
    }

    function clear() {
      map.clear();
    }

    return {
      engineSource: ENGINE_SOURCES.NEURAL,
      getExact,
      lookup,
      getByFenAny,
      set,
      invalidatePosition,
      invalidateModel,
      pruneExpired,
      clear,
      size: () => map.size,
      entries: () => Array.from(map.values()),
    };
  }

  /**
   * Bounded Neural Evaluation History per game/session, retaining full provenance
   * and perspective metadata without persisting every transient live scroll.
   */
  function createNeuralHistory(maxEntries = 200) {
    const entries = [];
    const byPlyKey = new Map();

    function record(neuralRes, meta = {}) {
      if (!neuralRes || (!isNeuralSource(neuralRes.engineSource) && !isNeuralSource(neuralRes.source))) {
        return null;
      }
      const src = sanitizeEngineSource(neuralRes.engineSource || neuralRes.source);
      const fen = neuralRes.fen || meta.fen || '';
      const positionKey = positionCoreKey(fen);
      const ply = typeof meta.ply === 'number' ? meta.ply : null;
      const modelHash = neuralRes.modelHash ? String(neuralRes.modelHash).toLowerCase() : null;
      const modelVersion = neuralRes.modelVersion || null;
      const searchDepth = neuralRes.searchDepth ?? 1;
      const quiescenceDepth = neuralRes.quiescenceDepth ?? 2;
      const timestamp = Date.now();

      const item = {
        fen,
        positionKey,
        ply,
        engineSource: src,
        engineFamily: ENGINE_SOURCES.NEURAL,
        engineLabel: ENGINE_LABELS[src] || ENGINE_LABELS[ENGINE_SOURCES.NEURAL],
        modelKey: neuralRes.modelKey || (src === ENGINE_SOURCES.NEURAL_V2C ? 'v2c' : (src === ENGINE_SOURCES.NEURAL_V1 ? 'v1' : null)),
        modelVersion,
        modelHash,
        searchDepth,
        quiescenceDepth,
        searchConfig: `d${searchDepth}q${quiescenceDepth}/mpv${meta.multiPV || neuralRes.rankedMoves?.length || 1}`,
        scorePerspective: 'white',
        evaluationWhiteCp: neuralRes.evaluationWhiteCp ?? neuralRes.evaluationCp ?? 0,
        evaluationStmCp: neuralRes.evaluationStmCp ?? 0,
        whiteScore: neuralRes.whiteScore || { type: 'cp', value: neuralRes.evaluationWhiteCp ?? 0 },
        wdl: neuralRes.wdlStm || neuralRes.wdl || null,
        wdlWhite: neuralRes.wdlWhite || null,
        bestMove: neuralRes.bestMove || null,
        rankedMoves: Array.isArray(neuralRes.rankedMoves) ? neuralRes.rankedMoves.slice(0, 5) : [],
        requestId: neuralRes.requestId ?? null,
        timestamp,
      };

      if (ply !== null) {
        const key = `${ply}|${positionKey}|${src}|${modelHash || 'none'}`;
        const existingIdx = byPlyKey.get(key);
        if (existingIdx !== undefined && entries[existingIdx]) {
          entries[existingIdx] = item;
          return item;
        }
        entries.push(item);
        byPlyKey.set(key, entries.length - 1);
      } else {
        entries.push(item);
      }

      if (entries.length > maxEntries) {
        const dropCount = entries.length - maxEntries;
        entries.splice(0, dropCount);
        byPlyKey.clear();
        entries.forEach((e, idx) => {
          if (e.ply !== null) byPlyKey.set(`${e.ply}|${e.positionKey}|${e.engineSource}|${e.modelHash || 'none'}`, idx);
        });
      }
      return item;
    }

    function clear() {
      entries.length = 0;
      byPlyKey.clear();
    }

    return {
      record,
      list: () => entries.slice(),
      clear,
      size: () => entries.length,
    };
  }

  /**
   * Identify ECO opening from SAN sequence prefix (longest match) or fallback FEN.
   */
  function identifyOpening(moves = [], fen = null) {
    const cleanSans = Array.isArray(moves)
      ? moves.map((m) => String(typeof m === 'string' ? m : (m.san || '')).replace(/[+#!?]+$/g, ''))
      : [];

    if (cleanSans.length > 0) {
      let bestMatch = null;
      for (const entry of OPENING_BOOK) {
        if (entry.moves.length > cleanSans.length) continue;
        let allMatch = true;
        for (let i = 0; i < entry.moves.length; i++) {
          if (cleanSans[i] !== entry.moves[i]) {
            allMatch = false;
            break;
          }
        }
        if (allMatch && (!bestMatch || entry.moves.length > bestMatch.moves.length)) {
          bestMatch = entry;
        }
      }
      if (bestMatch) {
        return {
          eco: bestMatch.eco,
          name: bestMatch.name,
          plyMatched: bestMatch.moves.length,
        };
      }
    }

    if (fen) {
      const parts = fen.trim().split(/\s+/);
      const shortKey = `${parts[0] || ''} ${parts[1] || 'w'}`;
      if (OPENING_FENS[shortKey]) {
        return { ...OPENING_FENS[shortKey], plyMatched: 0 };
      }
    }
    return null;
  }

  /**
   * Compute material distribution & phase ('opening' | 'middlegame' | 'endgame').
   */
  function classifyGamePhase(fen) {
    const chess = ns.chess;
    const state = chess ? chess.parseFEN(fen) : null;
    if (!state) return null;

    const counts = {
      w: { p: 0, n: 0, b: 0, r: 0, q: 0, minorBishopsDark: false, minorBishopsLight: false },
      b: { p: 0, n: 0, b: 0, r: 0, q: 0, minorBishopsDark: false, minorBishopsLight: false },
    };

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const ch = state.board[r][c];
        if (!ch) continue;
        const side = ch === ch.toUpperCase() ? 'w' : 'b';
        const t = ch.toLowerCase();
        if (t !== 'k' && counts[side][t] !== undefined) {
          counts[side][t]++;
          if (t === 'b') {
            if ((r + c) % 2 === 0) counts[side].minorBishopsLight = true;
            else counts[side].minorBishopsDark = true;
          }
        }
      }
    }

    const nonPawnWhite = counts.w.n * 320 + counts.w.b * 330 + counts.w.r * 500 + counts.w.q * 900;
    const nonPawnBlack = counts.b.n * 320 + counts.b.b * 330 + counts.b.r * 500 + counts.b.q * 900;
    const totalWhite = nonPawnWhite + counts.w.p * 100;
    const totalBlack = nonPawnBlack + counts.b.p * 100;
    const queensTotal = counts.w.q + counts.b.q;

    let phase = 'middlegame';
    if (
      (nonPawnWhite <= 1300 && nonPawnBlack <= 1300) ||
      (queensTotal === 0 && nonPawnWhite + nonPawnBlack <= 2000)
    ) {
      phase = 'endgame';
    } else if (state.fullmove <= 10 && queensTotal === 2 && nonPawnWhite >= 2400 && nonPawnBlack >= 2400) {
      // Count undeveloped minor pieces on back rank
      let backMinors = 0;
      for (const c of [1, 2, 5, 6]) {
        const wp = state.board[7][c];
        const bp = state.board[0][c];
        if (wp === 'N' || wp === 'B') backMinors++;
        if (bp === 'n' || bp === 'b') backMinors++;
      }
      if (backMinors >= 3) phase = 'opening';
    }

    return {
      phase,
      counts,
      nonPawnWhite,
      nonPawnBlack,
      materialDiffCp: totalWhite - totalBlack,
    };
  }

  /**
   * Detect endgame category + positional insights (passed pawns, development, king activity, etc.).
   */
  function analyzePositionalInsights(fen, historyMoves = []) {
    const chess = ns.chess;
    const state = chess ? chess.parseFEN(fen) : null;
    if (!state) return null;

    const phaseInfo = classifyGamePhase(fen);
    const opening = identifyOpening(historyMoves, fen);
    const board = state.board;
    const insights = [];

    // Passed, isolated & doubled pawns
    const passed = { white: [], black: [] };
    const pawnsByFile = { w: Array(8).fill(0), b: Array(8).fill(0) };

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const ch = board[r][c];
        if (ch === 'P') pawnsByFile.w[c]++;
        else if (ch === 'p') pawnsByFile.b[c]++;
      }
    }

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const ch = board[r][c];
        if (ch !== 'P' && ch !== 'p') continue;
        const isW = ch === 'P';
        const sq = chess.coordsToSq(r, c);
        let isPassed = true;
        for (let rr = isW ? r - 1 : r + 1; isW ? rr >= 0 : rr < 8; rr += isW ? -1 : 1) {
          for (const dc of [-1, 0, 1]) {
            const nc = c + dc;
            if (nc >= 0 && nc < 8 && board[rr][nc] === (isW ? 'p' : 'P')) {
              isPassed = false;
              break;
            }
          }
          if (!isPassed) break;
        }
        if (isPassed) passed[isW ? 'white' : 'black'].push(sq);
      }
    }

    let isolatedW = 0, isolatedB = 0, doubledW = 0, doubledB = 0;
    for (let c = 0; c < 8; c++) {
      if (pawnsByFile.w[c] > 1) doubledW += pawnsByFile.w[c] - 1;
      if (pawnsByFile.b[c] > 1) doubledB += pawnsByFile.b[c] - 1;
      if (pawnsByFile.w[c] > 0 && !(c > 0 && pawnsByFile.w[c - 1]) && !(c < 7 && pawnsByFile.w[c + 1])) {
        isolatedW += pawnsByFile.w[c];
      }
      if (pawnsByFile.b[c] > 0 && !(c > 0 && pawnsByFile.b[c - 1]) && !(c < 7 && pawnsByFile.b[c + 1])) {
        isolatedB += pawnsByFile.b[c];
      }
    }

    // Center occupancy & control
    let wCenter = 0, bCenter = 0;
    for (const [r, c] of [[3, 3], [3, 4], [4, 3], [4, 4]]) {
      const p = board[r][c];
      if (p && p === p.toUpperCase()) wCenter++;
      else if (p && p === p.toLowerCase()) bCenter++;
      if (chess.isSquareAttacked(board, r, c, 'w')) wCenter++;
      if (chess.isSquareAttacked(board, r, c, 'b')) bCenter++;
    }

    // Minor piece development (off starting rank)
    let wMinorsHome = 0, bMinorsHome = 0;
    for (const c of [1, 2, 5, 6]) {
      if (board[7][c] === 'N' || board[7][c] === 'B') wMinorsHome++;
      if (board[0][c] === 'n' || board[0][c] === 'b') bMinorsHome++;
    }
    const wDev = Math.max(0, 4 - wMinorsHome);
    const bDev = Math.max(0, 4 - bMinorsHome);

    // King locations & centralization
    let wkPos = null, bkPos = null;
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (board[r][c] === 'K') wkPos = [r, c];
        if (board[r][c] === 'k') bkPos = [r, c];
      }
    }
    const centerDist = (pos) => pos ? Math.abs(pos[0] - 3.5) + Math.abs(pos[1] - 3.5) : 7;
    const wkCastled = !!(wkPos && wkPos[0] === 7 && (wkPos[1] >= 6 || wkPos[1] <= 2));
    const bkCastled = !!(bkPos && bkPos[0] === 0 && (bkPos[1] >= 6 || bkPos[1] <= 2));

    // Endgame archetype classification
    let endgameType = null;
    if (phaseInfo.phase === 'endgame') {
      const { w, b } = phaseInfo.counts;
      const totalMinors = w.n + w.b + b.n + b.b;
      const totalRooks = w.r + b.r;
      const totalQueens = w.q + b.q;
      if (chess.isInsufficientMaterial(state)) {
        endgameType = 'Insufficient Material Draw';
      } else if (totalQueens === 0 && totalRooks === 0 && totalMinors === 0) {
        endgameType = 'King & Pawn Endgame';
      } else if (totalQueens === 0 && totalRooks > 0 && totalMinors === 0) {
        endgameType = 'Rook Endgame';
      } else if (totalQueens === 0 && totalRooks === 0 && w.b === 1 && b.b === 1 && w.n === 0 && b.n === 0) {
        const oppColors = (w.minorBishopsLight && b.minorBishopsDark) || (w.minorBishopsDark && b.minorBishopsLight);
        endgameType = oppColors ? 'Opposite-Colored Bishops' : 'Same-Colored Bishops';
      } else if (totalQueens > 0 && totalRooks === 0 && totalMinors === 0) {
        endgameType = 'Queen Endgame';
      } else if (totalQueens === 0 && totalRooks === 0) {
        endgameType = 'Minor Piece Endgame';
      } else {
        endgameType = 'Rook & Piece Endgame';
      }
    }

    // Build grounded factual insights
    if (phaseInfo.materialDiffCp !== 0) {
      const ahead = phaseInfo.materialDiffCp > 0 ? 'White' : 'Black';
      insights.push(`Material: ${ahead} leads by +${(Math.abs(phaseInfo.materialDiffCp) / 100).toFixed(1)} pawns.`);
    } else {
      insights.push('Material is numerically balanced.');
    }

    if (phaseInfo.phase === 'opening') {
      insights.push(`Development: White ${wDev}/4 · Black ${bDev}/4 minor pieces off home rank.`);
      insights.push(`King safety: White ${wkCastled ? 'castled' : 'king central/un-castled'}, Black ${bkCastled ? 'castled' : 'king central/un-castled'}.`);
      insights.push(`Center control index: White ${wCenter} vs Black ${bCenter}.`);
    } else if (phaseInfo.phase === 'endgame') {
      const wkC = centerDist(wkPos);
      const bkC = centerDist(bkPos);
      const activeKing = Math.abs(wkC - bkC) < 0.8 ? 'Kings are similarly centralized' : (wkC < bkC ? 'White king is more centralized' : 'Black king is more centralized');
      insights.push(`${endgameType}: ${activeKing}.`);
      if (passed.white.length || passed.black.length) {
        const parts = [];
        if (passed.white.length) parts.push(`White (${passed.white.join(', ')})`);
        if (passed.black.length) parts.push(`Black (${passed.black.join(', ')})`);
        insights.push(`Passed pawns: ${parts.join(' · ')}.`);
      } else {
        insights.push('No passed pawns yet — look for pawn breaks or king infiltration.');
      }
    } else {
      if (passed.white.length || passed.black.length) {
        const parts = [];
        if (passed.white.length) parts.push(`W: ${passed.white.join(', ')}`);
        if (passed.black.length) parts.push(`B: ${passed.black.join(', ')}`);
        insights.push(`Passed pawns: ${parts.join(' | ')}.`);
      } else {
        insights.push(`Center activity: White ${wCenter} vs Black ${bCenter}.`);
      }
      if (isolatedW || isolatedB || doubledW || doubledB) {
        insights.push(`Pawn structure weaknesses — White (iso ${isolatedW}, dbl ${doubledW}) · Black (iso ${isolatedB}, dbl ${doubledB}).`);
      } else {
        insights.push(`Kings: White ${wkCastled ? 'castled' : 'uncastled'} · Black ${bkCastled ? 'castled' : 'uncastled'}.`);
      }
    }

    return {
      phase: phaseInfo.phase,
      phaseLabel: phaseInfo.phase.charAt(0).toUpperCase() + phaseInfo.phase.slice(1),
      endgameType,
      opening,
      materialDiffCp: phaseInfo.materialDiffCp,
      passedPawns: passed,
      development: { white: wDev, black: bDev },
      kingCastled: { white: wkCastled, black: bkCastled },
      insights: insights.slice(0, 4),
    };
  }

  function resolveTerminalScore(fen) {
    const chess = ns.chess;
    if (!chess || !fen) return null;
    const state = chess.parseFEN(fen);
    if (!state) return null;
    if (chess.isCheckmate(state)) {
      return {
        type: 'mate',
        value: 0,
        winner: state.turn === 'b' ? 'white' : 'black',
      };
    }
    if (chess.isStalemate(state) || chess.isInsufficientMaterial(state)) {
      return { type: 'cp', value: 0, draw: true };
    }
    return null;
  }

  function scoreToWhiteCP(score) {
    if (!score || typeof score.value !== 'number') return 0;
    if (score.type === 'mate') {
      if (score.value === 0) {
        if (score.winner === 'white') return 10000;
        if (score.winner === 'black') return -10000;
        return Object.is(score.value, -0) ? -10000 : 0;
      }
      if (score.value > 0) return 10000 - Math.min(99, score.value) * 20;
      if (score.value < 0) return -10000 - Math.max(-99, score.value) * 20;
      return 0;
    }
    return score.value;
  }

  function scoreToMoverCP(whiteScore, moverColor) {
    const sign = moverColor === 'black' || moverColor === 'b' ? -1 : 1;
    if (whiteScore && whiteScore.type === 'mate' && whiteScore.value === 0 && whiteScore.winner) {
      return scoreToWhiteCP(whiteScore) * sign;
    }
    if (ns.suggestions && typeof ns.suggestions.scoreToMoverCP === 'function') {
      return ns.suggestions.scoreToMoverCP(whiteScore, moverColor === 'black' || moverColor === 'b' ? 'b' : 'w');
    }
    return scoreToWhiteCP(whiteScore) * sign;
  }

  function formatEvalText(score) {
    if (!score || typeof score.value !== 'number') return '—';
    if (score.type === 'mate') {
      if (score.value === 0) {
        if (score.winner === 'white') return '+M0';
        if (score.winner === 'black') return '-M0';
        return '#';
      }
      return `${score.value >= 0 ? '+' : '-'}M${Math.abs(score.value)}`;
    }
    const p = score.value / 100;
    return `${p >= 0 ? '+' : ''}${p.toFixed(1)}`;
  }

  /**
   * Classify a played move by comparing best position eval before vs position eval after.
   */
  function classifyMoveQuality(evalBefore, evalAfter, moverColor, playedUci = null, bestMoveBefore = null) {
    const beforeMoverCP = scoreToMoverCP(evalBefore, moverColor);
    const afterMoverCP = scoreToMoverCP(evalAfter, moverColor);
    const cpLoss = Math.max(0, Math.round(beforeMoverCP - afterMoverCP));

    const normPlayed = playedUci ? playedUci.toLowerCase() : null;
    const normBest = bestMoveBefore ? bestMoveBefore.toLowerCase() : null;
    const matchedEngineTop = !!(normPlayed && normBest && normPlayed === normBest);

    const missedForcedMate =
      evalBefore &&
      evalBefore.type === 'mate' &&
      scoreToMoverCP(evalBefore, moverColor) > 5000 &&
      (!evalAfter || evalAfter.type !== 'mate' || scoreToMoverCP(evalAfter, moverColor) < 0);

    if (matchedEngineTop || cpLoss <= 12) {
      return { key: 'best', label: 'Best', symbol: '★', tone: 'best', cpLoss };
    }
    if (missedForcedMate || cpLoss > 260) {
      return { key: 'blunder', label: 'Blunder', symbol: '??', tone: 'blunder', cpLoss };
    }
    if (cpLoss <= 30) {
      return { key: 'excellent', label: 'Excellent', symbol: '!', tone: 'strong', cpLoss };
    }
    if (cpLoss <= 60) {
      return { key: 'good', label: 'Good', symbol: '', tone: 'good', cpLoss };
    }
    if (cpLoss <= 130) {
      return { key: 'inaccuracy', label: 'Inaccuracy', symbol: '?!', tone: 'warn', cpLoss };
    }
    return { key: 'mistake', label: 'Mistake', symbol: '?', tone: 'warn', cpLoss };
  }

  function accuracyFromACPL(acpl) {
    if (acpl == null) return null;
    const raw = 103.1668 * Math.exp(-0.04354 * Math.min(300, Math.max(0, acpl))) - 3.1669;
    return Math.round(Math.max(0, Math.min(100, raw)));
  }

  // Chessio estimate: map White's evaluation onto a bounded 0–100 scale,
  // penalize only drops for the mover, then give every played move equal weight.
  // Mate sentinels therefore cannot dominate the average for an entire game.
  function meanMoveAccuracy(moves, color) {
    const sign = color === 'white' ? 1 : -1;
    const chances = score => 100 / (1 + Math.exp(-sign * scoreToWhiteCP(score) / 270));
    let total = 0, count = 0;
    for (const move of moves) {
      if (move.color !== color) continue;
      const drop = Math.max(0, chances(move.scoreBefore) - chances(move.scoreAfter));
      total += move.bestMoveBefore && move.bestMoveBefore === move.uci
        ? 100 : Math.max(0, 103.1668 * Math.exp(-0.04354 * drop) - 3.1668);
      count++;
    }
    return count ? Math.round(total / count) : null;
  }

  // Review annotations are separate from the base quality keys used by Coach.
  const reviewTypes = [
    ['brilliant', 'Brilliant', '!!', '#23c6b0', 'A sound piece sacrifice found by Stockfish.'],
    ['great', 'Great', '!', '#65afff', 'A strong tactical move in a difficult position.'],
    ['tricky', 'Tricky', '!?', '#af91ff', 'A sound forcing alternative to the top move.'],
    ['book', 'Book', '▤', '#dfac7d', 'Follows a line in the Chessio opening book.'],
    ['best', 'Best', '★', '#91ce55', 'The top choice or a near-equivalent move.'],
    ['excellent', 'Excellent', '◆', '#90bf70', 'Very close to the top choice.'],
    ['good', 'Good', '✓', '#a1bd8e', 'A solid move with a small loss.'],
    ['inaccuracy', 'Inaccuracy', '?!', '#ffca42', 'Gives away a small advantage.'],
    ['mistake', 'Mistake', '?', '#ff964d', 'A better move was available.'],
    ['miss', 'Miss', '×', '#ff7967', 'Missed a forced mate or gave up a winning advantage.'],
    ['blunder', 'Blunder', '??', '#ff5259', 'A major drop in the evaluation.'],
  ].map(([key,label,symbol,color,hint]) => ({key,label,symbol,color,hint}));

  function reviewGame(startFen, summary) {
    const moves = summary.analyzedMoves;
    const book = startFen === ns.chess.START_FEN ? identifyOpening(moves)?.plyMatched || 0 : 0;
    const rows = reviewTypes.map(type => ({...type, white: [], black: []}));
    const byKey = new Map(rows.map(row => [row.key, row]));
    const byPly = new Map();
    const samples = { white: 0, black: 0 };
    for (const mv of moves) {
      if (!mv.classification) continue;
      const sign = mv.color === 'white' ? 1 : -1;
      const before = sign * scoreToWhiteCP(mv.scoreBefore);
      const after = sign * scoreToWhiteCP(mv.scoreAfter);
      const top = mv.bestMoveBefore === mv.uci;
      const forcing = /[x+#=]/.test(mv.san);
      let key = mv.classification.key;
      if (mv.ply <= book) key = 'book';
      else if (!top && ((before > 5000 && after < 5000 && after < 250) ||
               (before >= 200 && after <= 30))) key = 'miss';
      else if (top && after >= -80 && before < 300) {
        if (forcing && (before <= -40 || /#/.test(mv.san) || after > 5000)) key = 'great';
        // Require a real material offer on the destination, net of any capture.
        if (ns.threats?.seeCaptureGain && /^[NBRQ]/.test(mv.san) && !mv.san.includes('#')) {
          const state = ns.chess.parseFEN(mv.fenAfter);
          const [r,c] = ns.chess.sqToCoords(mv.uci.slice(2,4));
          const captured = ns.chess.parseFEN(mv.fenBefore).board[r][c]?.toLowerCase();
          const gain = ({p:100,n:320,b:330,r:500,q:900})[captured] || 0;
          if (ns.threats.seeCaptureGain(state.board,r,c,state.turn) - gain >= 150) key = 'brilliant';
        }
      } else if (!top && forcing && after >= -80 && mv.classification.cpLoss <= 30) key = 'tricky';
      const row = byKey.get(key);
      row[mv.color].push(mv.ply);
      byPly.set(mv.ply, row);
      if (key !== 'book' && Math.abs(before) < 5000) samples[mv.color]++;
    }
    // A coarse game-quality scale, not a fitted player rating or an Elo update.
    function estimate(side) {
      const accuracy = summary[side + 'Accuracy'];
      if (accuracy == null || samples[side] < 10) return null;
      return 400 + 50 * Math.round(40 * Math.pow(accuracy / 100, 3));
    }
    return { rows, byPly, white: estimate('white'), black: estimate('black') };
  }

  /**
   * Compute Stockfish move-by-move evaluations, ACPL, accuracy %, critical swings & graph data.
   * Strictly rejects Chessio Neural, Human Mode, or unattributed Unknown entries so Stockfish ACPL
   * is NEVER computed from Neural Mode values.
   */
  function computeGameSummary(startFen, moves = [], evalLookupFn, opts = {}) {
    const requireExplicitSource = Boolean(opts && opts.requireExplicitSource);
    const acceptStockfishEntry = (res) => {
      if (!res || typeof res !== 'object') return null;
      if (isNeuralPayload(res)) return null;
      const explicitSrc = res.engineSource || (res.provenance && res.provenance.engineSource) || null;
      if (explicitSrc && explicitSrc !== ENGINE_SOURCES.STOCKFISH) return null;
      if (requireExplicitSource && explicitSrc !== ENGINE_SOURCES.STOCKFISH) return null;
      return res;
    };

    const lookup = (fen) => acceptStockfishEntry(typeof evalLookupFn === 'function' ? evalLookupFn(fen) : null);
    const startEntry = lookup(startFen);
    const startScore = startEntry?.lines?.[0]?.score || null;

    const points = [
      {
        ply: 0,
        san: 'Start',
        color: null,
        fen: startFen,
        engineSource: ENGINE_SOURCES.STOCKFISH,
        engineLabel: ENGINE_LABELS[ENGINE_SOURCES.STOCKFISH],
        scorePerspective: 'white',
        score: startScore,
        whiteCP: startScore ? Math.max(-800, Math.min(800, scoreToWhiteCP(startScore))) : 0,
        evalText: formatEvalText(startScore),
        classification: null,
        evaluated: !!startScore,
        depth: startEntry?.lines?.[0]?.depth ?? null,
      },
    ];

    const whiteLosses = [];
    const blackLosses = [];
    const whiteCounts = { best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 };
    const blackCounts = { best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 };
    const analyzedMoves = [];
    const criticalMoments = [];

    for (let i = 0; i < moves.length; i++) {
      const mv = moves[i];
      const beforeRes = lookup(mv.fenBefore);
      const afterRes = lookup(mv.fenAfter);
      const beforeScore = beforeRes?.lines?.[0]?.score || null;
      let afterScore = afterRes?.lines?.[0]?.score || null;
      const terminalAfter = resolveTerminalScore(mv.fenAfter);
      if (terminalAfter && (!afterScore || (afterScore.type === 'mate' && afterScore.value === 0 && !afterScore.winner))) {
        afterScore = terminalAfter;
      }
      const bestMoveBefore = beforeRes?.bestMove || beforeRes?.lines?.[0]?.pv?.[0] || null;

      let classification = null;
      if (beforeScore && afterScore) {
        classification = classifyMoveQuality(beforeScore, afterScore, mv.color, mv.uci, bestMoveBefore);
        if (mv.color === 'white') {
          whiteLosses.push(classification.cpLoss);
          whiteCounts[classification.key] = (whiteCounts[classification.key] || 0) + 1;
        } else {
          blackLosses.push(classification.cpLoss);
          blackCounts[classification.key] = (blackCounts[classification.key] || 0) + 1;
        }

        const swing = Math.abs(scoreToWhiteCP(afterScore) - scoreToWhiteCP(beforeScore));
        if (classification.key === 'blunder' || classification.key === 'mistake' || swing >= 140) {
          criticalMoments.push({
            ply: mv.ply,
            fullmove: mv.fullmove,
            color: mv.color,
            san: mv.san,
            bestSan: bestMoveBefore && ns.chess ? ns.chess.moveToSAN(mv.fenBefore, bestMoveBefore) : bestMoveBefore,
            classification,
            swing: Math.round(swing),
            evalBeforeText: formatEvalText(beforeScore),
            evalAfterText: formatEvalText(afterScore),
          });
        }
      }

      const fallbackScore = afterScore || points[points.length - 1].score;
      points.push({
        ply: mv.ply,
        fullmove: mv.fullmove,
        color: mv.color,
        san: mv.san,
        fen: mv.fenAfter,
        engineSource: ENGINE_SOURCES.STOCKFISH,
        engineLabel: ENGINE_LABELS[ENGINE_SOURCES.STOCKFISH],
        scorePerspective: 'white',
        score: afterScore,
        whiteCP: fallbackScore ? Math.max(-800, Math.min(800, scoreToWhiteCP(fallbackScore))) : 0,
        evalText: formatEvalText(afterScore),
        classification,
        evaluated: !!afterScore,
        depth: afterRes?.lines?.[0]?.depth ?? null,
      });

      analyzedMoves.push({
        ...mv,
        engineSource: ENGINE_SOURCES.STOCKFISH,
        scoreBefore: beforeScore,
        scoreAfter: afterScore,
        bestMoveBefore,
        bestSanBefore: bestMoveBefore && ns.chess ? ns.chess.moveToSAN(mv.fenBefore, bestMoveBefore) : null,
        classification,
      });
    }

    const avg = (arr) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : null);
    const whiteACPL = avg(whiteLosses);
    const blackACPL = avg(blackLosses);
    const scoredPlies = whiteLosses.length + blackLosses.length;
    const complete = scoredPlies === moves.length;

    return {
      engineSource: ENGINE_SOURCES.STOCKFISH,
      engineLabel: ENGINE_LABELS[ENGINE_SOURCES.STOCKFISH],
      points,
      analyzedMoves,
      criticalMoments: criticalMoments.slice(0, 6),
      whiteACPL,
      blackACPL,
      scoredPlies,
      whiteAccuracy: complete ? meanMoveAccuracy(analyzedMoves, 'white') : null,
      blackAccuracy: complete ? meanMoveAccuracy(analyzedMoves, 'black') : null,
      whiteCounts,
      blackCounts,
      evaluatedPlies: points.filter((p) => p.ply > 0 && p.evaluated).length,
      totalPlies: moves.length,
    };
  }

  /**
   * Separate Chessio Neural game evaluation summary & graph series.
   * Accepts ONLY approved Chessio Neural records and separates V1 vs V2-C when
   * opts.engineSource / opts.modelHash is specified (NEVER mixed into Stockfish ACPL).
   */
  function computeNeuralGameSummary(startFen, moves = [], neuralLookupFn, opts = {}) {
    const reqSrc = opts && isNeuralSource(opts.engineSource) ? opts.engineSource : null;
    const reqHash = opts && opts.modelHash ? String(opts.modelHash).toLowerCase() : null;
    const acceptNeuralEntry = (res) => {
      if (!res || typeof res !== 'object') return null;
      if (!isNeuralPayload(res)) return null;
      const eSrc = sanitizeEngineSource(res.engineSource || res.source);
      if (reqSrc && eSrc !== reqSrc && eSrc !== ENGINE_SOURCES.NEURAL) return null;
      if (reqHash && res.modelHash && String(res.modelHash).toLowerCase() !== reqHash) return null;
      return res;
    };

    const lookup = (fen) => acceptNeuralEntry(typeof neuralLookupFn === 'function' ? neuralLookupFn(fen) : null);
    const startEntry = lookup(startFen);
    const startScore = startEntry ? (startEntry.whiteScore || startEntry.lines?.[0]?.score || null) : null;
    let dominantSource = reqSrc || (startEntry ? sanitizeEngineSource(startEntry.engineSource || startEntry.source) : ENGINE_SOURCES.NEURAL);

    const points = [
      {
        ply: 0,
        san: 'Start',
        color: null,
        fen: startFen,
        positionKey: positionCoreKey(startFen),
        engineSource: dominantSource,
        engineLabel: ENGINE_LABELS[dominantSource] || ENGINE_LABELS[ENGINE_SOURCES.NEURAL],
        modelVersion: startEntry?.modelVersion || null,
        modelHash: startEntry?.modelHash || null,
        searchDepth: startEntry?.searchDepth ?? null,
        quiescenceDepth: startEntry?.quiescenceDepth ?? null,
        scorePerspective: 'white',
        score: startScore,
        whiteCP: startScore ? Math.max(-800, Math.min(800, scoreToWhiteCP(startScore))) : 0,
        evaluationWhiteCp: startEntry?.evaluationWhiteCp ?? (startScore ? Math.round(scoreToWhiteCP(startScore)) : null),
        evaluationStmCp: startEntry?.evaluationStmCp ?? null,
        wdl: startEntry?.wdlStm || startEntry?.wdl || null,
        wdlWhite: startEntry?.wdlWhite || null,
        evalText: formatEvalText(startScore),
        evaluated: !!startScore,
      },
    ];

    const neuralWhiteLosses = [];
    const neuralBlackLosses = [];
    const neuralAnalyzedMoves = [];
    const neuralCriticalSwings = [];
    let modelVersion = startEntry?.modelVersion || null;
    let modelHash = startEntry?.modelHash || null;

    for (let i = 0; i < moves.length; i++) {
      const mv = moves[i];
      const beforeRes = lookup(mv.fenBefore);
      const afterRes = lookup(mv.fenAfter);
      const entrySrc = sanitizeEngineSource(afterRes?.engineSource || afterRes?.source || beforeRes?.engineSource || beforeRes?.source || dominantSource);
      if (isNeuralSource(entrySrc) && dominantSource === ENGINE_SOURCES.NEURAL && entrySrc !== ENGINE_SOURCES.NEURAL) {
        dominantSource = entrySrc;
      }
      if (!modelVersion && (afterRes?.modelVersion || beforeRes?.modelVersion)) {
        modelVersion = afterRes?.modelVersion || beforeRes?.modelVersion || null;
      }
      if (!modelHash && (afterRes?.modelHash || beforeRes?.modelHash)) {
        modelHash = afterRes?.modelHash || beforeRes?.modelHash || null;
      }

      const beforeScore = beforeRes ? (beforeRes.whiteScore || beforeRes.lines?.[0]?.score || null) : null;
      const afterScore = afterRes ? (afterRes.whiteScore || afterRes.lines?.[0]?.score || null) : null;
      const bestMoveBefore = beforeRes?.bestMove || beforeRes?.rankedMoves?.[0]?.uci || null;

      let neuralClassification = null;
      if (beforeScore && afterScore) {
        neuralClassification = classifyMoveQuality(beforeScore, afterScore, mv.color, mv.uci, bestMoveBefore);
        if (mv.color === 'white') neuralWhiteLosses.push(neuralClassification.cpLoss);
        else neuralBlackLosses.push(neuralClassification.cpLoss);

        const swing = Math.abs(scoreToWhiteCP(afterScore) - scoreToWhiteCP(beforeScore));
        if (neuralClassification.key === 'blunder' || neuralClassification.key === 'mistake' || swing >= 140) {
          neuralCriticalSwings.push({
            ply: mv.ply,
            fullmove: mv.fullmove,
            color: mv.color,
            san: mv.san,
            bestSan: bestMoveBefore && ns.chess ? ns.chess.moveToSAN(mv.fenBefore, bestMoveBefore) : bestMoveBefore,
            classification: neuralClassification,
            swing: Math.round(swing),
            evalBeforeText: formatEvalText(beforeScore),
            evalAfterText: formatEvalText(afterScore),
            engineSource: entrySrc,
            modelVersion: afterRes?.modelVersion || beforeRes?.modelVersion || modelVersion,
          });
        }
      }

      const fallbackScore = afterScore || points[points.length - 1].score;
      points.push({
        ply: mv.ply,
        fullmove: mv.fullmove,
        color: mv.color,
        san: mv.san,
        fen: mv.fenAfter,
        positionKey: positionCoreKey(mv.fenAfter),
        engineSource: entrySrc,
        engineLabel: ENGINE_LABELS[entrySrc] || ENGINE_LABELS[ENGINE_SOURCES.NEURAL],
        modelVersion: afterRes?.modelVersion || modelVersion,
        modelHash: afterRes?.modelHash || modelHash,
        searchDepth: afterRes?.searchDepth ?? null,
        quiescenceDepth: afterRes?.quiescenceDepth ?? null,
        scorePerspective: 'white',
        score: afterScore,
        whiteCP: fallbackScore ? Math.max(-800, Math.min(800, scoreToWhiteCP(fallbackScore))) : 0,
        evaluationWhiteCp: afterRes?.evaluationWhiteCp ?? (afterScore ? Math.round(scoreToWhiteCP(afterScore)) : null),
        evaluationStmCp: afterRes?.evaluationStmCp ?? null,
        wdl: afterRes?.wdlStm || afterRes?.wdl || null,
        wdlWhite: afterRes?.wdlWhite || null,
        evalText: formatEvalText(afterScore),
        classification: neuralClassification,
        evaluated: !!afterScore,
      });

      neuralAnalyzedMoves.push({
        ...mv,
        engineSource: entrySrc,
        modelVersion: afterRes?.modelVersion || beforeRes?.modelVersion || modelVersion,
        modelHash: afterRes?.modelHash || beforeRes?.modelHash || modelHash,
        scoreBefore: beforeScore,
        scoreAfter: afterScore,
        bestMoveBefore,
        bestSanBefore: bestMoveBefore && ns.chess ? ns.chess.moveToSAN(mv.fenBefore, bestMoveBefore) : null,
        classification: neuralClassification,
      });
    }

    const avg = (arr) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : null);
    if (points.length > 0 && points[0].engineSource === ENGINE_SOURCES.NEURAL && dominantSource !== ENGINE_SOURCES.NEURAL) {
      points[0].engineSource = dominantSource;
      points[0].engineLabel = ENGINE_LABELS[dominantSource] || ENGINE_LABELS[ENGINE_SOURCES.NEURAL];
    }

    return {
      engineSource: dominantSource,
      engineFamily: ENGINE_SOURCES.NEURAL,
      engineLabel: ENGINE_LABELS[dominantSource] || ENGINE_LABELS[ENGINE_SOURCES.NEURAL],
      metricLabel: `${ENGINE_LABELS[dominantSource] || 'Chessio Neural'} Avg Δ cp (non-ACPL)`,
      modelVersion,
      modelHash,
      points,
      analyzedMoves: neuralAnalyzedMoves,
      criticalMoments: neuralCriticalSwings.slice(0, 6),
      neuralWhiteAvgLossCp: avg(neuralWhiteLosses),
      neuralBlackAvgLossCp: avg(neuralBlackLosses),
      evaluatedPlies: points.filter((p) => p.ply > 0 && p.evaluated).length,
      totalPlies: moves.length,
    };
  }

  /**
   * Compare two positions (e.g., Game Anchor vs Explored Alternative) cleanly.
   */
  function comparePositions(anchorFen, anchorScore, exploredFen, exploredScore, exploredSan = '') {
    const baseInsights = analyzePositionalInsights(anchorFen);
    const expInsights = analyzePositionalInsights(exploredFen);
    if (!baseInsights || !expInsights) return null;

    const baseCP = anchorScore ? scoreToWhiteCP(anchorScore) : null;
    const expCP = exploredScore ? scoreToWhiteCP(exploredScore) : null;
    const deltaWhiteCP = baseCP != null && expCP != null ? Math.round(expCP - baseCP) : null;
    const materialDeltaCp = expInsights.materialDiffCp - baseInsights.materialDiffCp;

    const notes = [];
    if (deltaWhiteCP != null) {
      const pawns = (deltaWhiteCP / 100).toFixed(2);
      notes.push(
        deltaWhiteCP === 0
          ? 'Same objective evaluation as anchor.'
          : `${deltaWhiteCP > 0 ? '+' : ''}${pawns} pawns White shift (${deltaWhiteCP > 0 ? 'better for White' : 'better for Black'}).`
      );
    } else {
      notes.push('Evaluating variation against anchor…');
    }
    if (materialDeltaCp !== 0) {
      notes.push(`Material shift: ${materialDeltaCp > 0 ? '+' : ''}${(materialDeltaCp / 100).toFixed(1)} White.`);
    }
    if (expInsights.endgameType && expInsights.endgameType !== baseInsights.endgameType) {
      notes.push(`Transitions to ${expInsights.endgameType}.`);
    }

    return {
      exploredSan,
      anchorEvalText: formatEvalText(anchorScore),
      exploredEvalText: formatEvalText(exploredScore),
      deltaWhiteCP,
      materialDeltaCp,
      phase: expInsights.phaseLabel,
      summary: notes.join(' '),
    };
  }

  /**
   * Interactive Variation Explorer starting from any anchor FEN.
   */
  function createVariationExplorer(anchorFen) {
    const chess = ns.chess;
    const parsedAnchor = chess && anchorFen ? chess.parseFEN(anchorFen) : null;
    const cleanAnchor = parsedAnchor ? chess.generateFEN(parsedAnchor) : (chess ? chess.START_FEN : anchorFen);
    const nodes = [{ fen: cleanAnchor, uci: null, san: 'Anchor' }];
    let cursor = 0;

    function playMove(uciOrSan) {
      if (!chess) return null;
      const curFen = nodes[cursor].fen;
      let res = chess.makeMove(curFen, uciOrSan);
      if (!res && typeof uciOrSan === 'string' && /^[a-h][1-8][a-h][1-8]$/i.test(uciOrSan.trim())) {
        res = chess.makeMove(curFen, `${uciOrSan.trim().toLowerCase()}q`);
      }
      if (!res) return null;

      // Truncate forward future branch if branching mid-line, or step forward if matching existing next move
      if (nodes[cursor + 1] && nodes[cursor + 1].uci === res.uci) {
        cursor++;
      } else {
        nodes.splice(cursor + 1);
        nodes.push({ fen: res.fen, uci: res.uci, san: res.san });
        cursor = nodes.length - 1;
      }
      return nodes[cursor];
    }

    function stepBack() {
      if (cursor > 0) cursor--;
      return nodes[cursor];
    }

    function stepForward() {
      if (cursor < nodes.length - 1) cursor++;
      return nodes[cursor];
    }

    function jumpTo(idx) {
      if (idx >= 0 && idx < nodes.length) cursor = idx;
      return nodes[cursor];
    }

    function reset() {
      nodes.splice(1);
      cursor = 0;
      return nodes[0];
    }

    return {
      anchorFen: cleanAnchor,
      playMove,
      stepBack,
      stepForward,
      jumpTo,
      reset,
      currentNode: () => nodes[cursor],
      currentFen: () => nodes[cursor].fen,
      isAtAnchor: () => cursor === 0,
      getLineMoves: () => nodes.slice(1),
      getCursor: () => cursor,
      getLength: () => nodes.length,
    };
  }

  ns.analysis = {
    OPENING_BOOK,
    ENGINE_SOURCES,
    ENGINE_LABELS,
    isNeuralSource,
    sanitizeEngineSource,
    positionCoreKey,
    createProvenance,
    normalizeProvenance,
    isNeuralPayload,
    normalizeCacheKey,
    normalizeNeuralCacheKey,
    createEvalCache,
    createNeuralEvalCache,
    createNeuralHistory,
    identifyOpening,
    classifyGamePhase,
    analyzePositionalInsights,
    resolveTerminalScore,
    scoreToWhiteCP,
    scoreToMoverCP,
    formatEvalText,
    classifyMoveQuality,
    accuracyFromACPL,
    reviewGame,
    computeGameSummary,
    computeNeuralGameSummary,
    comparePositions,
    createVariationExplorer,
  };
})(typeof window !== 'undefined' ? window : globalThis);
