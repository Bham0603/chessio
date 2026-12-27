// =============================================================================
// engines/neural-v2-search/transposition-table.js — Bounded Zobrist TT (M11.4.2)
// =============================================================================

(function (global) {
  'use strict';

  const isNode = typeof module !== 'undefined' && module.exports && typeof require === 'function';
  const utils = isNode ? require('./search-utils') : (global.__chessio && global.__chessio.neuralSearchUtilsV2);
  if (!utils) {
    throw new Error('search-utils.js must be loaded before transposition-table.js');
  }

  const { TT_BOUND, scoreToTT, scoreFromTT } = utils;

  const PIECE_INDEX = Object.create(null);
  PIECE_INDEX.P = 0; PIECE_INDEX.N = 1; PIECE_INDEX.B = 2; PIECE_INDEX.R = 3; PIECE_INDEX.Q = 4; PIECE_INDEX.K = 5;
  PIECE_INDEX.p = 6; PIECE_INDEX.n = 7; PIECE_INDEX.b = 8; PIECE_INDEX.r = 9; PIECE_INDEX.q = 10; PIECE_INDEX.k = 11;

  // Deterministic 64-bit SplitMix32 Zobrist key generator
  function createPrng(seedInit) {
    let state = seedInit >>> 0;
    return function next32() {
      state = (state + 0x9e3779b9) >>> 0;
      let z = state;
      z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
      z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
      return (z ^ (z >>> 16)) >>> 0;
    };
  }

  const ZOBRIST = (() => {
    const rng = createPrng(0x20261142);
    const pieceLo = new Uint32Array(12 * 64);
    const pieceHi = new Uint32Array(12 * 64);
    for (let i = 0; i < 12 * 64; i++) {
      pieceLo[i] = rng();
      pieceHi[i] = rng();
    }
    const turnBlackLo = rng();
    const turnBlackHi = rng();
    const castlingLo = new Uint32Array(16);
    const castlingHi = new Uint32Array(16);
    for (let i = 0; i < 16; i++) {
      castlingLo[i] = rng();
      castlingHi[i] = rng();
    }
    const epLo = new Uint32Array(65);
    const epHi = new Uint32Array(65);
    for (let i = 0; i < 65; i++) {
      epLo[i] = rng();
      epHi[i] = rng();
    }
    return { pieceLo, pieceHi, turnBlackLo, turnBlackHi, castlingLo, castlingHi, epLo, epHi };
  })();

  function castlingMask(castlingStr) {
    if (!castlingStr || castlingStr === '-') return 0;
    let m = 0;
    if (castlingStr.indexOf('K') !== -1) m |= 1;
    if (castlingStr.indexOf('Q') !== -1) m |= 2;
    if (castlingStr.indexOf('k') !== -1) m |= 4;
    if (castlingStr.indexOf('q') !== -1) m |= 8;
    return m;
  }

  function epIndex(epStr) {
    if (!epStr || epStr === '-' || epStr.length < 2) return 64;
    const fc = epStr.charCodeAt(0) - 97;
    const fr = 8 - parseInt(epStr[1], 10);
    if (fc < 0 || fc > 7 || fr < 0 || fr > 7 || Number.isNaN(fr)) return 64;
    return (fr << 3) | fc;
  }

  function computeZobristKey(state) {
    let lo = 0;
    let hi = 0;
    const board = state.board;
    for (let r = 0; r < 8; r++) {
      const row = board[r];
      const sqBase = r << 3;
      for (let c = 0; c < 8; c++) {
        const ch = row[c];
        if (!ch) continue;
        const pIdx = PIECE_INDEX[ch];
        if (pIdx === undefined) continue;
        const idx = pIdx * 64 + (sqBase | c);
        lo = (lo ^ ZOBRIST.pieceLo[idx]) >>> 0;
        hi = (hi ^ ZOBRIST.pieceHi[idx]) >>> 0;
      }
    }
    if (state.turn === 'b') {
      lo = (lo ^ ZOBRIST.turnBlackLo) >>> 0;
      hi = (hi ^ ZOBRIST.turnBlackHi) >>> 0;
    }
    const cm = castlingMask(state.castling);
    lo = (lo ^ ZOBRIST.castlingLo[cm]) >>> 0;
    hi = (hi ^ ZOBRIST.castlingHi[cm]) >>> 0;

    const ei = epIndex(state.ep);
    lo = (lo ^ ZOBRIST.epLo[ei]) >>> 0;
    hi = (hi ^ ZOBRIST.epHi[ei]) >>> 0;

    return { lo, hi };
  }

  function nextPow2(n) {
    let v = Math.max(256, Math.min(1 << 20, Math.floor(Number(n) || 65536)));
    let p = 256;
    while (p < v) p <<= 1;
    return p;
  }

  function createTranspositionTable(options = {}) {
    const capacity = nextPow2(options.size || 65536);
    const mask = capacity - 1;

    const keyHi = new Uint32Array(capacity);
    const keyLo = new Uint32Array(capacity);
    const depthArr = new Int16Array(capacity);
    const flagArr = new Uint8Array(capacity);
    const ageArr = new Uint16Array(capacity);
    const scoreArr = new Int32Array(capacity);
    const moveCodeArr = new Uint16Array(capacity);
    const validArr = new Uint8Array(capacity);

    let currentAge = 1;
    let usedSlots = 0;
    let modelHash = options.modelHash || null;
    let searchSignature = options.searchSignature || null;

    const stats = {
      probes: 0,
      hits: 0,
      misses: 0,
      exactHits: 0,
      lowerCutoffs: 0,
      upperCutoffs: 0,
      depthInsufficient: 0,
      stores: 0,
      overwrites: 0,
      collisionReplacements: 0,
      keyCollisions: 0,
      skippedRepetition: 0,
      skippedFiftyMove: 0,
    };

    function resetStats() {
      stats.probes = 0;
      stats.hits = 0;
      stats.misses = 0;
      stats.exactHits = 0;
      stats.lowerCutoffs = 0;
      stats.upperCutoffs = 0;
      stats.depthInsufficient = 0;
      stats.stores = 0;
      stats.overwrites = 0;
      stats.collisionReplacements = 0;
      stats.keyCollisions = 0;
      stats.skippedRepetition = 0;
      stats.skippedFiftyMove = 0;
    }

    function clear() {
      validArr.fill(0);
      ageArr.fill(0);
      keyHi.fill(0);
      keyLo.fill(0);
      depthArr.fill(0);
      flagArr.fill(0);
      scoreArr.fill(0);
      moveCodeArr.fill(0);
      usedSlots = 0;
      currentAge = 1;
      resetStats();
    }

    function ensureContext(nextModelHash, nextSearchSignature) {
      if (
        (nextModelHash && modelHash && nextModelHash !== modelHash) ||
        (nextSearchSignature && searchSignature && nextSearchSignature !== searchSignature)
      ) {
        clear();
      }
      if (nextModelHash) modelHash = nextModelHash;
      if (nextSearchSignature) searchSignature = nextSearchSignature;
    }

    function newSearch() {
      currentAge = (currentAge % 65534) + 1;
      if (currentAge === 1) {
        // Age wrapped around cleanly; invalidate old age tags safely
        validArr.fill(0);
        usedSlots = 0;
      }
    }

    function probe(kHi, kLo, depth, alpha, beta, ply, opts = {}) {
      stats.probes += 1;
      if (opts.halfmove >= 90) {
        stats.skippedFiftyMove += 1;
        stats.misses += 1;
        return { hit: false, cutoff: false, score: null, bound: null, moveCode: 0, storedDepth: -1 };
      }

      const idx = kLo & mask;
      if (validArr[idx] === 0) {
        stats.misses += 1;
        return { hit: false, cutoff: false, score: null, bound: null, moveCode: 0, storedDepth: -1 };
      }

      if (keyHi[idx] !== kHi || keyLo[idx] !== kLo) {
        stats.keyCollisions += 1;
        stats.misses += 1;
        return { hit: false, cutoff: false, score: null, bound: null, moveCode: 0, storedDepth: -1 };
      }

      stats.hits += 1;
      const moveCode = moveCodeArr[idx];
      const storedDepth = depthArr[idx];
      const flag = flagArr[idx];
      const ttScore = scoreFromTT(scoreArr[idx], ply);

      if (storedDepth < depth) {
        stats.depthInsufficient += 1;
        return { hit: true, cutoff: false, score: null, bound: flag, moveCode, storedDepth };
      }

      if (flag === TT_BOUND.EXACT) {
        stats.exactHits += 1;
        return { hit: true, cutoff: true, score: ttScore, bound: flag, moveCode, storedDepth };
      }
      if (flag === TT_BOUND.LOWER && ttScore >= beta) {
        stats.lowerCutoffs += 1;
        return { hit: true, cutoff: true, score: ttScore, bound: flag, moveCode, storedDepth };
      }
      if (flag === TT_BOUND.UPPER && ttScore <= alpha) {
        stats.upperCutoffs += 1;
        return { hit: true, cutoff: true, score: ttScore, bound: flag, moveCode, storedDepth };
      }

      return { hit: true, cutoff: false, score: null, bound: flag, moveCode, storedDepth };
    }

    function store(kHi, kLo, depth, score, flag, bestMoveCode, ply, opts = {}) {
      if (opts.repetitionDependent) {
        stats.skippedRepetition += 1;
        return false;
      }
      if (opts.halfmove >= 90) {
        stats.skippedFiftyMove += 1;
        return false;
      }

      const idx = kLo & mask;
      const occupied = validArr[idx] !== 0;
      const sameKey = occupied && keyHi[idx] === kHi && keyLo[idx] === kLo;

      if (occupied) {
        const oldDepth = depthArr[idx];
        const oldAge = ageArr[idx];
        if (sameKey) {
          // Prefer deeper or EXACT entries, or entries from the current search generation
          const shouldReplace =
            depth > oldDepth ||
            oldAge !== currentAge ||
            (depth === oldDepth && flag === TT_BOUND.EXACT);
          if (!shouldReplace) {
            if (!moveCodeArr[idx] && bestMoveCode) moveCodeArr[idx] = bestMoveCode;
            return false;
          }
          stats.overwrites += 1;
        } else {
          // Different key collision: replace stale-age entries or shallower entries
          const shouldReplace = oldAge !== currentAge || depth >= oldDepth;
          if (!shouldReplace) return false;
          stats.collisionReplacements += 1;
        }
      } else {
        usedSlots += 1;
      }

      validArr[idx] = 1;
      keyHi[idx] = kHi;
      keyLo[idx] = kLo;
      depthArr[idx] = depth;
      flagArr[idx] = flag;
      ageArr[idx] = currentAge;
      scoreArr[idx] = scoreToTT(score, ply);
      moveCodeArr[idx] = bestMoveCode || (sameKey ? moveCodeArr[idx] : 0);
      stats.stores += 1;
      return true;
    }

    function getStats() {
      const hitRatePct = stats.probes > 0 ? Math.round((stats.hits / stats.probes) * 1000) / 10 : 0;
      const fillPct = Math.round((usedSlots / capacity) * 1000) / 10;
      const memoryBytes =
        keyHi.byteLength +
        keyLo.byteLength +
        depthArr.byteLength +
        flagArr.byteLength +
        ageArr.byteLength +
        scoreArr.byteLength +
        moveCodeArr.byteLength +
        validArr.byteLength;
      return {
        capacity,
        usedSlots,
        fillPct,
        memoryBytes,
        currentAge,
        modelHash,
        searchSignature,
        hitRatePct,
        ...stats,
      };
    }

    return {
      capacity,
      probe,
      store,
      newSearch,
      clear,
      resetStats,
      ensureContext,
      getStats,
    };
  }

  const api = {
    ZOBRIST,
    computeZobristKey,
    createTranspositionTable,
  };

  if (isNode) {
    module.exports = api;
  }
  const ns = (global.__chessio = global.__chessio || { modules: {} });
  ns.neuralTTV2 = api;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis);
