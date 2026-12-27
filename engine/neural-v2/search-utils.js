// =============================================================================
// engines/neural-v2-search/search-utils.js — Shared V2 Search Constants & Helpers
// =============================================================================

(function (global) {
  'use strict';

  const MATE_SCORE = 30000;
  const MATE_THRESHOLD = 28000;
  const INF = 40000;
  const MAX_LEAF_EVAL_CP = 19000;
  const MAX_SEARCH_PLY = 64;

  const TT_BOUND = Object.freeze({
    EXACT: 0,
    LOWER: 1,
    UPPER: 2,
  });

  const PROMO_TO_CODE = { n: 1, b: 2, r: 3, q: 4 };
  const CODE_TO_PROMO = ['', 'n', 'b', 'r', 'q'];
  const PIECE_ORDER_VALUE = Object.freeze({
    p: 100,
    n: 320,
    b: 330,
    r: 500,
    q: 900,
    k: 20000,
  });
  const PROMO_ORDER_VALUE = Object.freeze({
    q: 900,
    r: 500,
    b: 330,
    n: 320,
  });

  function nowMs() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  function clampLeafEval(cp) {
    if (!Number.isFinite(cp) || cp === 0) return 0;
    if (cp > MAX_LEAF_EVAL_CP) return MAX_LEAF_EVAL_CP;
    if (cp < -MAX_LEAF_EVAL_CP) return -MAX_LEAF_EVAL_CP;
    return cp;
  }

  function normalizeZero(s) {
    return Object.is(s, -0) || s === 0 ? 0 : s;
  }

  function negateScore(s) {
    return s === 0 ? 0 : -s;
  }

  function isMateScore(score) {
    return Math.abs(score) >= MATE_THRESHOLD;
  }

  /**
   * Normalize a root-relative mate score for storage in the transposition table
   * at search `ply`, converting distance-from-root to distance-from-current-node.
   */
  function scoreToTT(score, ply) {
    const s = Math.round(score);
    if (s >= MATE_THRESHOLD) return s + ply;
    if (s <= -MATE_THRESHOLD) return s - ply;
    return s;
  }

  /**
   * Restore a transposition-table score back to root-relative mate distance at `ply`.
   */
  function scoreFromTT(ttScore, ply) {
    if (ttScore >= MATE_THRESHOLD) return ttScore - ply;
    if (ttScore <= -MATE_THRESHOLD) return ttScore + ply;
    return ttScore;
  }

  /**
   * Pack move coordinates + promotion into a non-zero 16-bit integer (0 = none).
   */
  function encodeMove(m) {
    if (!m) return 0;
    const pCode = m.promo ? (PROMO_TO_CODE[String(m.promo).toLowerCase()] || 0) : 0;
    return (
      (m.fr & 7) |
      ((m.fc & 7) << 3) |
      ((m.tr & 7) << 6) |
      ((m.tc & 7) << 9) |
      ((pCode & 7) << 12) |
      0x8000
    );
  }

  function uciToMoveCode(uci) {
    if (!uci || typeof uci !== 'string' || uci.length < 4) return 0;
    const fc = uci.charCodeAt(0) - 97;
    const fr = 8 - parseInt(uci[1], 10);
    const tc = uci.charCodeAt(2) - 97;
    const tr = 8 - parseInt(uci[3], 10);
    if (fc < 0 || fc > 7 || fr < 0 || fr > 7 || tc < 0 || tc > 7 || tr < 0 || tr > 7) return 0;
    const pCode = uci[4] ? (PROMO_TO_CODE[uci[4].toLowerCase()] || 0) : 0;
    return (
      (fr & 7) |
      ((fc & 7) << 3) |
      ((tr & 7) << 6) |
      ((tc & 7) << 9) |
      ((pCode & 7) << 12) |
      0x8000
    );
  }

  function decodeMoveCodeUci(code) {
    if (!code || (code & 0x8000) === 0) return null;
    const FILES = 'abcdefgh';
    const fr = code & 7;
    const fc = (code >> 3) & 7;
    const tr = (code >> 6) & 7;
    const tc = (code >> 9) & 7;
    const pCode = (code >> 12) & 7;
    return `${FILES[fc]}${8 - fr}${FILES[tc]}${8 - tr}${CODE_TO_PROMO[pCode] || ''}`;
  }

  function orientWdlToRoot(wdl, rootRelativePly) {
    if (!wdl) return { win: 1 / 3, draw: 1 / 3, loss: 1 / 3 };
    if ((rootRelativePly & 1) === 0) {
      return { win: wdl.win, draw: wdl.draw, loss: wdl.loss };
    }
    return { win: wdl.loss, draw: wdl.draw, loss: wdl.win };
  }

  function terminalWdlFromScore(scoreCp) {
    if (scoreCp >= MATE_THRESHOLD) {
      return { wdl: { win: 1, draw: 0, loss: 0 }, winProbability: 1 };
    }
    if (scoreCp <= -MATE_THRESHOLD) {
      return { wdl: { win: 0, draw: 0, loss: 1 }, winProbability: 0 };
    }
    return { wdl: { win: 0, draw: 1, loss: 0 }, winProbability: 0.5 };
  }

  const api = {
    MATE_SCORE,
    MATE_THRESHOLD,
    INF,
    MAX_LEAF_EVAL_CP,
    MAX_SEARCH_PLY,
    TT_BOUND,
    PIECE_ORDER_VALUE,
    PROMO_ORDER_VALUE,
    nowMs,
    clampLeafEval,
    normalizeZero,
    negateScore,
    isMateScore,
    scoreToTT,
    scoreFromTT,
    encodeMove,
    uciToMoveCode,
    decodeMoveCodeUci,
    orientWdlToRoot,
    terminalWdlFromScore,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  const ns = (global.__chessio = global.__chessio || { modules: {} });
  ns.neuralSearchUtilsV2 = api;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis);
