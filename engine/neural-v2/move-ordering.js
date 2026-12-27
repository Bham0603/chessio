// =============================================================================
// engines/neural-v2-search/move-ordering.js — Deterministic Move Ordering (M11.4.2)
// =============================================================================

(function (global) {
  'use strict';

  const isNode = typeof module !== 'undefined' && module.exports && typeof require === 'function';
  const utils = isNode ? require('./search-utils') : (global.__chessio && global.__chessio.neuralSearchUtilsV2);
  if (!utils) {
    throw new Error('search-utils.js must be loaded before move-ordering.js');
  }

  const {
    MAX_SEARCH_PLY,
    PIECE_ORDER_VALUE,
    PROMO_ORDER_VALUE,
    encodeMove,
  } = utils;

  function createMoveOrderingContext(maxPly = MAX_SEARCH_PLY) {
    const killers = Array.from({ length: maxPly + 4 }, () => [0, 0]);
    const history = new Int32Array(2 * 64 * 64);

    const stats = {
      totalCutoffs: 0,
      firstMoveCutoffs: 0,
      cutoffIndexSum: 0,
      pvMoveCutoffs: 0,
      ttCutoffs: 0,
      promotionCutoffs: 0,
      captureCutoffs: 0,
      killerCutoffs: 0,
      quietHistoryCutoffs: 0,
      otherCutoffs: 0,
    };

    function resetStats() {
      stats.totalCutoffs = 0;
      stats.firstMoveCutoffs = 0;
      stats.cutoffIndexSum = 0;
      stats.pvMoveCutoffs = 0;
      stats.ttCutoffs = 0;
      stats.promotionCutoffs = 0;
      stats.captureCutoffs = 0;
      stats.killerCutoffs = 0;
      stats.quietHistoryCutoffs = 0;
      stats.otherCutoffs = 0;
    }

    function clearAll() {
      for (let i = 0; i < killers.length; i++) {
        killers[i][0] = 0;
        killers[i][1] = 0;
      }
      history.fill(0);
      resetStats();
    }

    function ageHistory() {
      for (let i = 0; i < history.length; i++) {
        history[i] >>= 1;
      }
      // Keep killers fresh across depths or decay by shifting only at new game
    }

    function historyIndex(turnChar, m) {
      const side = turnChar === 'b' ? 1 : 0;
      const fromSq = (m.fr << 3) | m.fc;
      const toSq = (m.tr << 3) | m.tc;
      return (side << 12) | (fromSq << 6) | toSq;
    }

    function scoreMove(m, state, ply, opts = {}) {
      const code = encodeMove(m);
      if (opts.pvMoveCode && code === opts.pvMoveCode) return 1000000;
      if (opts.ttMoveCode && code === opts.ttMoveCode) return 900000;

      const capVal = m.captured ? (PIECE_ORDER_VALUE[m.captured.toLowerCase()] || 100) : 0;
      const attVal = PIECE_ORDER_VALUE[m.piece.toLowerCase()] || 100;
      const mvvLva = m.captured ? (capVal * 10 - Math.floor(attVal / 10)) : 0;

      if (m.promo) {
        return 800000 + (PROMO_ORDER_VALUE[m.promo] || 300) + mvvLva;
      }

      if (m.captured) {
        // Winning or equal captures outrank killers; potentially losing captures rank below good history quiets
        if (capVal >= attVal) {
          return 600000 + mvvLva;
        }
        return 200000 + mvvLva;
      }

      if (ply >= 0 && ply < killers.length) {
        if (code === killers[ply][0]) return 500000;
        if (code === killers[ply][1]) return 490000;
      }

      const hScore = history[historyIndex(state.turn, m)];
      if (hScore > 0) {
        return 300000 + Math.min(80000, hScore);
      }

      return m.isCastle ? 100200 : 100000;
    }

    function orderMoves(moves, state, ply, opts = {}) {
      if (!Array.isArray(moves) || moves.length <= 1) return moves;
      if (opts.baselineOnly) {
        // Simple V1 baseline ordering (MVV-LVA + promo + castle) without TT/killers/history
        moves.sort((a, b) => {
          const sa = (a.captured ? (10000 + (PIECE_ORDER_VALUE[a.captured.toLowerCase()] || 100) * 10 - Math.floor((PIECE_ORDER_VALUE[a.piece.toLowerCase()] || 100) / 10)) : 0)
            + (a.promo ? 5000 + (PROMO_ORDER_VALUE[a.promo] || 300) : 0)
            + (a.isCastle ? 200 : 0);
          const sb = (b.captured ? (10000 + (PIECE_ORDER_VALUE[b.captured.toLowerCase()] || 100) * 10 - Math.floor((PIECE_ORDER_VALUE[b.piece.toLowerCase()] || 100) / 10)) : 0)
            + (b.promo ? 5000 + (PROMO_ORDER_VALUE[b.promo] || 300) : 0)
            + (b.isCastle ? 200 : 0);
          return sb - sa;
        });
        return moves;
      }

      const scored = new Array(moves.length);
      for (let i = 0; i < moves.length; i++) {
        scored[i] = { m: moves[i], s: scoreMove(moves[i], state, ply, opts) };
      }
      scored.sort((a, b) => b.s - a.s);
      for (let i = 0; i < moves.length; i++) {
        moves[i] = scored[i].m;
      }
      return moves;
    }

    function recordCutoff(info) {
      const { move, moveIndex, ply, turnChar, depth, pvMoveCode, ttMoveCode } = info;
      stats.totalCutoffs += 1;
      if (moveIndex === 0) stats.firstMoveCutoffs += 1;
      stats.cutoffIndexSum += moveIndex;

      const code = encodeMove(move);
      if (pvMoveCode && code === pvMoveCode) {
        stats.pvMoveCutoffs += 1;
      } else if (ttMoveCode && code === ttMoveCode) {
        stats.ttCutoffs += 1;
      } else if (move.promo) {
        stats.promotionCutoffs += 1;
      } else if (move.captured) {
        stats.captureCutoffs += 1;
      } else {
        if (ply >= 0 && ply < killers.length) {
          if (killers[ply][0] === code || killers[ply][1] === code) {
            stats.killerCutoffs += 1;
          } else {
            stats.quietHistoryCutoffs += 1;
          }
          if (killers[ply][0] !== code) {
            killers[ply][1] = killers[ply][0];
            killers[ply][0] = code;
          }
        } else {
          stats.otherCutoffs += 1;
        }
        const hIdx = historyIndex(turnChar, move);
        const bonus = Math.min(4096, Math.max(1, depth * depth));
        history[hIdx] = Math.min(60000, history[hIdx] + bonus);
      }
    }

    function getStats() {
      const firstMoveCutoffRatePct = stats.totalCutoffs > 0
        ? Math.round((stats.firstMoveCutoffs / stats.totalCutoffs) * 1000) / 10
        : 0;
      const avgCutoffMoveIndex = stats.totalCutoffs > 0
        ? Math.round((stats.cutoffIndexSum / stats.totalCutoffs) * 100) / 100
        : 0;
      const ttCutoffRatePct = stats.totalCutoffs > 0
        ? Math.round((stats.ttCutoffs / stats.totalCutoffs) * 1000) / 10
        : 0;
      const killerCutoffRatePct = stats.totalCutoffs > 0
        ? Math.round((stats.killerCutoffs / stats.totalCutoffs) * 1000) / 10
        : 0;
      return {
        ...stats,
        firstMoveCutoffRatePct,
        avgCutoffMoveIndex,
        ttCutoffRatePct,
        killerCutoffRatePct,
      };
    }

    return {
      scoreMove,
      orderMoves,
      recordCutoff,
      ageHistory,
      resetStats,
      clearAll,
      getStats,
    };
  }

  const api = {
    createMoveOrderingContext,
  };

  if (isNode) {
    module.exports = api;
  }
  const ns = (global.__chessio = global.__chessio || { modules: {} });
  ns.neuralOrderingV2 = api;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis);
