// =============================================================================
// engine/neural/quiescence-search.js — Bounded Neural Quiescence Search (M11.2)
// =============================================================================
// Self-contained Negamax + Alpha-Beta + bounded Quiescence Search driven
// strictly by Chessio's offline neural evaluator (zero Stockfish dependency).
//
// Features:
//   - Default 1 full ply + 2 quiescence plies (captures, promotions, evasions)
//   - Check evasions inside quiescence (no stand-pat while in check)
//   - Checkmate (mate-distance scoring), stalemate, 50-move, insufficient
//     material, and search-path repetition detection
//   - MVV-LVA + promotion move ordering (ordering only; zero heuristic eval)
//   - Exact root move ranking (all legal root moves scored cleanly without
//     fail-low upper-bound distortion) + optional pure root alpha-beta mode
//   - Cooperative root-move chunking via createSearchSession() for low-latency
//     Worker cancellation without duplicating search logic
// =============================================================================

(function (global) {
  'use strict';

  const isNode = typeof module !== 'undefined' && module.exports && typeof require === 'function';
  const chess = isNode ? require('./chess-rules-compat') : (global.__chessio && global.__chessio.chess);
  if (!chess) {
    throw new Error('chess-rules-compat.js must be loaded before quiescence-search.js');
  }

  const MATE_SCORE = 30000;
  const MATE_THRESHOLD = 28000;
  const INF = 40000;
  const MAX_LEAF_EVAL_CP = 19000;
  const ABORT_CHECK_INTERVAL = 64;

  // MVV-LVA values strictly for move ordering efficiency (NEVER added to score)
  const PIECE_ORDER_VALUE = {
    p: 100,
    n: 320,
    b: 330,
    r: 500,
    q: 900,
    k: 20000,
  };
  const PROMO_ORDER_VALUE = {
    q: 900,
    r: 500,
    b: 330,
    n: 320,
  };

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

  function negateScore(s) {
    return s === 0 ? 0 : -s;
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

  function scoreMoveForOrdering(m) {
    let s = 0;
    if (m.captured) {
      const victim = PIECE_ORDER_VALUE[m.captured.toLowerCase()] || 100;
      const attacker = PIECE_ORDER_VALUE[m.piece.toLowerCase()] || 100;
      s += 10000 + victim * 10 - Math.floor(attacker / 10);
    }
    if (m.promo) {
      s += 5000 + (PROMO_ORDER_VALUE[m.promo] || 300);
    }
    if (m.isCastle) {
      s += 200;
    }
    return s;
  }

  function orderMoves(moves) {
    if (moves.length <= 1) return moves;
    moves.sort((a, b) => scoreMoveForOrdering(b) - scoreMoveForOrdering(a));
    return moves;
  }

  /**
   * Create an incremental search session that can run synchronously in one call
   * or step root moves cooperatively across micro-slices in a Web Worker.
   */
  function createSearchSession(evaluator, fen, options = {}) {
    if (!evaluator || typeof evaluator.evaluateState !== 'function') {
      throw new Error('createSearchSession requires an initialized neural evaluator');
    }

    const tStart = nowMs();
    const fenCheck = chess.validateStrictFEN(fen);
    if (!fenCheck.ok) {
      throw new Error(`Invalid FEN: ${fenCheck.error}`);
    }

    const rootState = fenCheck.state;
    const normalizedFen = chess.generateFEN(rootState);
    const searchDepth = Math.max(1, Math.min(6, Math.floor(Number(options.searchDepth ?? 1))));
    const quiescenceDepth = Math.max(0, Math.min(6, Math.floor(Number(options.quiescenceDepth ?? 2))));
    const nodeLimit = Math.max(1, Math.floor(Number(options.nodeLimit ?? 25000)));
    const multiPV = (options.multiPV != null && Number.isFinite(Number(options.multiPV)) && Number(options.multiPV) >= 1)
      ? Math.floor(Number(options.multiPV))
      : null;
    const useAlphaBeta = options.useAlphaBeta !== false;
    const exactRootRanking = options.exactRootRanking !== false;
    const shouldAbort = typeof options.shouldAbort === 'function' ? options.shouldAbort : null;

    const repCounts = new Map();
    if (Array.isArray(options.historyKeys)) {
      for (const k of options.historyKeys) {
        repCounts.set(k, (repCounts.get(k) || 0) + 1);
      }
    }
    const rootKey = chess.positionKey4(rootState);
    if (!repCounts.has(rootKey)) {
      repCounts.set(rootKey, 1);
    }

    const rootStaticEval = evaluator.evaluateState(rootState);
    const rootMoves = chess.generateLegalMoves(rootState);
    const rootInCheck = chess.isInCheck(rootState.board, rootState.turn);
    const modelHeader = evaluator.header || {};

    let immediateTerminal = null;
    if (rootMoves.length === 0) {
      immediateTerminal = {
        terminalReason: rootInCheck ? 'checkmate' : 'stalemate',
        evaluationCp: rootInCheck ? -MATE_SCORE : 0,
        wdl: rootInCheck ? { win: 0, draw: 0, loss: 1 } : { win: 0, draw: 1, loss: 0 },
        winProbability: rootInCheck ? 0 : 0.5,
      };
    } else if (rootState.halfmove >= 100) {
      immediateTerminal = {
        terminalReason: 'fifty-move-rule',
        evaluationCp: 0,
        wdl: { win: 0, draw: 1, loss: 0 },
        winProbability: 0.5,
      };
    } else if (chess.isInsufficientMaterial(rootState)) {
      immediateTerminal = {
        terminalReason: 'insufficient-material',
        evaluationCp: 0,
        wdl: { win: 0, draw: 1, loss: 0 },
        winProbability: 0.5,
      };
    }

    if (immediateTerminal) {
      const doneResult = {
        modelVersion: modelHeader.modelVersion || 'CHNN-v1',
        modelHash: modelHeader.modelHash || null,
        fen: normalizedFen,
        bestMove: null,
        rankedMoves: [],
        evaluationCp: immediateTerminal.evaluationCp,
        staticEvalCp: rootStaticEval.evalCp,
        winProbability: immediateTerminal.winProbability,
        wdl: immediateTerminal.wdl,
        principalVariation: [],
        nodes: 1,
        elapsedMs: Math.round((nowMs() - tStart) * 1000) / 1000,
        searchDepth,
        quiescenceDepth,
        terminal: true,
        terminalReason: immediateTerminal.terminalReason,
        aborted: false,
        nodeLimitHit: false,
        source: 'chessio-neural',
      };
      return {
        isDone: () => true,
        abort: () => doneResult,
        step: () => true,
        finalize: () => doneResult,
      };
    }

    const orderedRoot = orderMoves(rootMoves.slice());
    const rankedMoves = [];
    let rootIdx = 0;
    let rootAlpha = -INF;
    let nodes = 0;
    let aborted = false;
    let nodeLimitHit = false;
    let finished = false;
    let cachedResult = null;

    function checkStop() {
      if (aborted || nodeLimitHit) return true;
      if (nodes >= nodeLimit) {
        nodeLimitHit = true;
        return true;
      }
      if (shouldAbort && (nodes & (ABORT_CHECK_INTERVAL - 1)) === 0) {
        if (shouldAbort()) {
          aborted = true;
          return true;
        }
      }
      return false;
    }

    function quiescence(state, qLeft, ply, alpha, beta) {
      nodes++;
      if (checkStop()) {
        const s = evaluator.evaluateState(state);
        return { score: clampLeafEval(s.evalCp), pv: [], leafWdl: s.wdl, leafPly: ply, stopped: true };
      }

      const posKey = chess.positionKey4(state);
      if (state.halfmove >= 100 || chess.isInsufficientMaterial(state) || (repCounts.get(posKey) || 0) >= 3) {
        return {
          score: 0,
          pv: [],
          leafWdl: { win: 0, draw: 1, loss: 0 },
          leafPly: ply,
          isTerminalDraw: true,
        };
      }

      const inCheck = chess.isInCheck(state.board, state.turn);

      if (inCheck) {
        if (qLeft <= 0) {
          if (!chess.hasAnyLegalMove(state)) {
            return {
              score: -(MATE_SCORE - ply),
              pv: [],
              leafWdl: { win: 0, draw: 0, loss: 1 },
              leafPly: ply,
              isMate: true,
            };
          }
          const evalRes = evaluator.evaluateState(state);
          return { score: clampLeafEval(evalRes.evalCp), pv: [], leafWdl: evalRes.wdl, leafPly: ply };
        }

        const evasions = orderMoves(chess.generateLegalMoves(state));
        if (evasions.length === 0) {
          return {
            score: -(MATE_SCORE - ply),
            pv: [],
            leafWdl: { win: 0, draw: 0, loss: 1 },
            leafPly: ply,
            isMate: true,
          };
        }

        let bestScore = -INF;
        let bestPv = [];
        let bestWdl = { win: 0, draw: 0, loss: 1 };
        let bestLeafPly = ply;

        for (let i = 0; i < evasions.length; i++) {
          const m = evasions[i];
          const nextState = chess.applyMoveToState(state, m);
          const nextKey = chess.positionKey4(nextState);
          repCounts.set(nextKey, (repCounts.get(nextKey) || 0) + 1);

          const child = quiescence(
            nextState,
            qLeft - 1,
            ply + 1,
            useAlphaBeta ? -beta : -INF,
            useAlphaBeta ? -alpha : INF
          );

          const prevCount = repCounts.get(nextKey) || 1;
          if (prevCount <= 1) repCounts.delete(nextKey);
          else repCounts.set(nextKey, prevCount - 1);

          if (aborted) break;

          const score = negateScore(child.score);
          if (score > bestScore) {
            bestScore = score;
            bestPv = [m.uci, ...child.pv];
            bestWdl = child.leafWdl;
            bestLeafPly = child.leafPly;
          }
          if (useAlphaBeta) {
            if (score > alpha) alpha = score;
            if (alpha >= beta) break;
          }
        }

        return { score: bestScore, pv: bestPv, leafWdl: bestWdl, leafPly: bestLeafPly };
      }

      const caps = qLeft > 0 ? orderMoves(chess.generateLegalCapturesAndPromotions(state)) : [];
      if (caps.length === 0) {
        if (!chess.hasAnyLegalMove(state)) {
          return {
            score: 0,
            pv: [],
            leafWdl: { win: 0, draw: 1, loss: 0 },
            leafPly: ply,
            isTerminalDraw: true,
          };
        }
        const evalRes = evaluator.evaluateState(state);
        return { score: clampLeafEval(evalRes.evalCp), pv: [], leafWdl: evalRes.wdl, leafPly: ply };
      }

      const standPatRes = evaluator.evaluateState(state);
      const standPat = clampLeafEval(standPatRes.evalCp);
      let bestScore = standPat;
      let bestPv = [];
      let bestWdl = standPatRes.wdl;
      let bestLeafPly = ply;

      if (useAlphaBeta) {
        if (standPat >= beta) {
          return { score: standPat, pv: [], leafWdl: standPatRes.wdl, leafPly: ply };
        }
        if (standPat > alpha) alpha = standPat;
      }

      for (let i = 0; i < caps.length; i++) {
        const m = caps[i];
        const nextState = chess.applyMoveToState(state, m);
        const nextKey = chess.positionKey4(nextState);
        repCounts.set(nextKey, (repCounts.get(nextKey) || 0) + 1);

        const child = quiescence(
          nextState,
          qLeft - 1,
          ply + 1,
          useAlphaBeta ? -beta : -INF,
          useAlphaBeta ? -alpha : INF
        );

        const prevCount = repCounts.get(nextKey) || 1;
        if (prevCount <= 1) repCounts.delete(nextKey);
        else repCounts.set(nextKey, prevCount - 1);

        if (aborted) break;

        const score = -child.score;
        if (score > bestScore) {
          bestScore = score;
          bestPv = [m.uci, ...child.pv];
          bestWdl = child.leafWdl;
          bestLeafPly = child.leafPly;
        }
        if (useAlphaBeta) {
          if (score > alpha) alpha = score;
          if (alpha >= beta) break;
        }
      }

      return { score: bestScore, pv: bestPv, leafWdl: bestWdl, leafPly: bestLeafPly };
    }

    function negamax(state, depthLeft, ply, alpha, beta) {
      if (depthLeft <= 0) {
        return quiescence(state, quiescenceDepth, ply, alpha, beta);
      }

      nodes++;
      if (checkStop()) {
        const s = evaluator.evaluateState(state);
        return { score: clampLeafEval(s.evalCp), pv: [], leafWdl: s.wdl, leafPly: ply, stopped: true };
      }

      const posKey = chess.positionKey4(state);
      if (state.halfmove >= 100 || chess.isInsufficientMaterial(state) || (repCounts.get(posKey) || 0) >= 3) {
        return {
          score: 0,
          pv: [],
          leafWdl: { win: 0, draw: 1, loss: 0 },
          leafPly: ply,
          isTerminalDraw: true,
        };
      }

      const moves = orderMoves(chess.generateLegalMoves(state));
      if (moves.length === 0) {
        const inChk = chess.isInCheck(state.board, state.turn);
        return {
          score: inChk ? -(MATE_SCORE - ply) : 0,
          pv: [],
          leafWdl: inChk ? { win: 0, draw: 0, loss: 1 } : { win: 0, draw: 1, loss: 0 },
          leafPly: ply,
          isMate: inChk,
          isTerminalDraw: !inChk,
        };
      }

      let bestScore = -INF;
      let bestPv = [];
      let bestWdl = { win: 1 / 3, draw: 1 / 3, loss: 1 / 3 };
      let bestLeafPly = ply;

      for (let i = 0; i < moves.length; i++) {
        const m = moves[i];
        const nextState = chess.applyMoveToState(state, m);
        const nextKey = chess.positionKey4(nextState);
        repCounts.set(nextKey, (repCounts.get(nextKey) || 0) + 1);

        const child = negamax(
          nextState,
          depthLeft - 1,
          ply + 1,
          useAlphaBeta ? -beta : -INF,
          useAlphaBeta ? -alpha : INF
        );

        const prevCount = repCounts.get(nextKey) || 1;
        if (prevCount <= 1) repCounts.delete(nextKey);
        else repCounts.set(nextKey, prevCount - 1);

        if (aborted) break;

        const score = -child.score;
        if (score > bestScore) {
          bestScore = score;
          bestPv = [m.uci, ...child.pv];
          bestWdl = child.leafWdl;
          bestLeafPly = child.leafPly;
        }
        if (useAlphaBeta) {
          if (score > alpha) alpha = score;
          if (alpha >= beta) break;
        }
      }

      return { score: bestScore, pv: bestPv, leafWdl: bestWdl, leafPly: bestLeafPly };
    }

    function searchSingleRootMove() {
      if (finished) return true;
      if (shouldAbort && shouldAbort()) {
        aborted = true;
        finished = true;
        return true;
      }
      if (rootIdx >= orderedRoot.length) {
        finished = true;
        return true;
      }
      if (nodes >= nodeLimit && rankedMoves.length > 0) {
        nodeLimitHit = true;
        finished = true;
        return true;
      }

      const m = orderedRoot[rootIdx++];
      const san = chess.moveToSAN(rootState, m, rootMoves);
      const nextState = chess.applyMoveToState(rootState, m);
      const childStatic = evaluator.evaluateState(nextState);
      const nextKey = chess.positionKey4(nextState);

      repCounts.set(nextKey, (repCounts.get(nextKey) || 0) + 1);

      let childSearch;
      if (searchDepth === 1 && quiescenceDepth === 0) {
        nodes++;
        const nextHasMove = chess.hasAnyLegalMove(nextState);
        if (!nextHasMove) {
          const inChk = chess.isInCheck(nextState.board, nextState.turn);
          childSearch = {
            score: inChk ? -(MATE_SCORE - 1) : 0,
            pv: [],
            leafWdl: inChk ? { win: 0, draw: 0, loss: 1 } : { win: 0, draw: 1, loss: 0 },
            leafPly: 1,
            isTerminalDraw: !inChk,
          };
        } else if (
          nextState.halfmove >= 100 ||
          chess.isInsufficientMaterial(nextState) ||
          (repCounts.get(nextKey) || 0) >= 3
        ) {
          childSearch = {
            score: 0,
            pv: [],
            leafWdl: { win: 0, draw: 1, loss: 0 },
            leafPly: 1,
            isTerminalDraw: true,
          };
        } else {
          childSearch = {
            score: clampLeafEval(childStatic.evalCp),
            pv: [],
            leafWdl: childStatic.wdl,
            leafPly: 1,
          };
        }
      } else {
        const childBeta = (!exactRootRanking && useAlphaBeta) ? -rootAlpha : INF;
        childSearch = negamax(nextState, searchDepth - 1, 1, -INF, childBeta);
      }

      const prevCount = repCounts.get(nextKey) || 1;
      if (prevCount <= 1) repCounts.delete(nextKey);
      else repCounts.set(nextKey, prevCount - 1);

      // Do not push half-aborted subtree scores
      if (aborted) {
        finished = true;
        return true;
      }

      const scoreCp = negateScore(childSearch.score);
      const staticChildCp = -childStatic.evalCp;
      const pv = [m.uci, ...childSearch.pv];

      let moveWdl;
      let moveWinProb;
      if (Math.abs(scoreCp) >= MATE_THRESHOLD || (scoreCp === 0 && childSearch.isTerminalDraw)) {
        const term = terminalWdlFromScore(scoreCp);
        moveWdl = term.wdl;
        moveWinProb = term.winProbability;
      } else {
        moveWdl = orientWdlToRoot(childSearch.leafWdl, childSearch.leafPly);
        moveWinProb = moveWdl.win + 0.5 * moveWdl.draw;
      }

      rankedMoves.push({
        uci: m.uci,
        san,
        scoreCp,
        staticEvalCp: staticChildCp,
        wdl: moveWdl,
        winProbability: moveWinProb,
        pv,
      });

      if (!exactRootRanking && useAlphaBeta && scoreCp > rootAlpha) {
        rootAlpha = scoreCp;
      }

      if (rootIdx >= orderedRoot.length) {
        finished = true;
        return true;
      }
      return false;
    }

    function step(sliceBudgetMs = Infinity) {
      if (finished) return true;
      const sliceStart = nowMs();
      while (!finished) {
        const done = searchSingleRootMove();
        if (done) return true;
        if (sliceBudgetMs < Infinity && (nowMs() - sliceStart) >= sliceBudgetMs) {
          return false;
        }
      }
      return true;
    }

    function finalize() {
      if (cachedResult) return cachedResult;
      rankedMoves.sort((a, b) => {
        if (b.scoreCp !== a.scoreCp) return b.scoreCp - a.scoreCp;
        return b.staticEvalCp - a.staticEvalCp;
      });
      const finalRanked = multiPV ? rankedMoves.slice(0, multiPV) : rankedMoves;
      const top = finalRanked[0] || null;
      cachedResult = {
        modelVersion: modelHeader.modelVersion || 'CHNN-v1',
        modelHash: modelHeader.modelHash || null,
        fen: normalizedFen,
        bestMove: aborted && !top ? null : (top ? top.uci : null),
        rankedMoves: finalRanked,
        evaluationCp: top ? top.scoreCp : clampLeafEval(rootStaticEval.evalCp),
        staticEvalCp: rootStaticEval.evalCp,
        winProbability: top ? top.winProbability : rootStaticEval.winProbability,
        wdl: top ? top.wdl : rootStaticEval.wdl,
        principalVariation: top ? top.pv : [],
        nodes: Math.max(1, nodes),
        elapsedMs: Math.round((nowMs() - tStart) * 1000) / 1000,
        searchDepth,
        quiescenceDepth,
        multiPV: multiPV || finalRanked.length,
        terminal: false,
        terminalReason: null,
        aborted,
        nodeLimitHit,
        source: 'chessio-neural',
      };
      return cachedResult;
    }

    return {
      isDone: () => finished,
      abort: () => {
        if (!finished) {
          aborted = true;
          finished = true;
        }
        return finalize();
      },
      step,
      finalize,
    };
  }

  function analyzePosition(evaluator, fen, options = {}) {
    const session = createSearchSession(evaluator, fen, options);
    session.step(Infinity);
    return session.finalize();
  }

  const api = {
    MATE_SCORE,
    MATE_THRESHOLD,
    MAX_LEAF_EVAL_CP,
    createSearchSession,
    analyzePosition,
    orderMoves,
    clampLeafEval,
  };

  if (isNode) {
    module.exports = api;
  }
  const ns = (global.__chessio = global.__chessio || { modules: {} });
  ns.neuralSearch = api;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis);
