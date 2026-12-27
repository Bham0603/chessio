// =============================================================================
// engines/neural-v2-search/neural-search-v2.js — Neural Search Engine V2
// =============================================================================
// Experimental search engine guided solely by Chessio's frozen CHNN v1 static
// evaluator (zero handcrafted positional bonuses, zero Stockfish code/weights).
//
// Features:
//   - Progressive Iterative Deepening (D1 -> D2 -> D3 -> D4+ within budgets)
//   - Alpha-Beta Negamax + Root MultiPV exact re-search
//   - Deterministic 64-bit Zobrist Transposition Table with mate normalization & GHI guard
//   - Killer moves, History heuristic, PV/TT move priority & MVV-LVA ordering
//   - Dedicated V2 Quiescence Search (captures, promos, check evasions, optional
//     bounded horizon quiet checks) + bounded horizon check extensions
// =============================================================================

(function (global) {
  'use strict';

  const isNode = typeof module !== 'undefined' && module.exports && typeof require === 'function';
  const chess = isNode ? require('../neural/chess-rules-compat') : (global.__chessio && global.__chessio.chess);
  const utils = isNode ? require('./search-utils') : (global.__chessio && global.__chessio.neuralSearchUtilsV2);
  const ttMod = isNode ? require('./transposition-table') : (global.__chessio && global.__chessio.neuralTTV2);
  const orderMod = isNode ? require('./move-ordering') : (global.__chessio && global.__chessio.neuralOrderingV2);
  const tmMod = isNode ? require('./search-time-manager') : (global.__chessio && global.__chessio.neuralTimeManagerV2);

  if (!chess || !utils || !ttMod || !orderMod || !tmMod) {
    throw new Error('neural-search-v2 dependencies failed to load');
  }

  const {
    MATE_SCORE,
    MATE_THRESHOLD,
    INF,
    TT_BOUND,
    nowMs,
    clampLeafEval,
    negateScore,
    encodeMove,
    orientWdlToRoot,
    terminalWdlFromScore,
  } = utils;

  function buildSearchSignature(opts) {
    return [
      `q${opts.quiescenceDepth}`,
      `ce${opts.useCheckExtensions ? opts.maxCheckExtensions : 0}`,
      `qc${opts.quietChecksInQ}`,
    ].join(':');
  }

  function createPersistentSearchContext(options = {}) {
    const tt = ttMod.createTranspositionTable({
      size: options.ttSize || 65536,
      modelHash: options.modelHash || null,
    });
    const ordering = orderMod.createMoveOrderingContext();
    return {
      tt,
      ordering,
      clear() {
        tt.clear();
        ordering.clearAll();
      },
      newGame() {
        tt.clear();
        ordering.clearAll();
      },
    };
  }

  function createSearchSessionV2(evaluator, fen, options = {}) {
    if (!evaluator || typeof evaluator.evaluateState !== 'function') {
      throw new Error('createSearchSessionV2 requires an initialized neural evaluator');
    }

    const fenCheck = chess.validateStrictFEN(fen);
    if (!fenCheck.ok) {
      throw new Error(`Invalid FEN: ${fenCheck.error}`);
    }

    const rootState = fenCheck.state;
    const normalizedFen = chess.generateFEN(rootState);
    const modelHeader = evaluator.header || {};
    const maxDepth = Math.max(1, Math.min(20, Math.floor(Number(options.maxDepth ?? options.searchDepth ?? 3))));
    const quiescenceDepth = Math.max(0, Math.min(8, Math.floor(Number(options.quiescenceDepth ?? 2))));
    const useTT = options.useTT !== false;
    const useAlphaBeta = options.useAlphaBeta !== false;
    const useMoveOrdering = options.useMoveOrdering !== false;
    const useCheckExtensions = Boolean(options.useCheckExtensions);
    const maxCheckExtensions = useCheckExtensions
      ? Math.max(0, Math.min(6, Math.floor(Number(options.maxCheckExtensions ?? 2))))
      : 0;
    const quietChecksInQ = Math.max(0, Math.min(2, Math.floor(Number(options.quietChecksInQ ?? 0))));
    const multiPVRaw = (options.multiPV != null && Number.isFinite(Number(options.multiPV)) && Number(options.multiPV) >= 1)
      ? Math.floor(Number(options.multiPV))
      : null;
    const exactRootAllMoves = Boolean(options.exactRootAllMoves);

    const tm = tmMod.createTimeManager({
      maxDepth,
      quiescenceDepth,
      nodeLimit: options.nodeLimit === undefined ? 250000 : options.nodeLimit,
      maxTimeMs: options.maxTimeMs ?? 0,
      maxPly: options.maxPly ?? 64,
      shouldAbort: options.shouldAbort,
    });

    const ctx = options.searchContext || createPersistentSearchContext({
      ttSize: options.ttSize || 65536,
      modelHash: modelHeader.modelHash || null,
    });
    const searchSig = buildSearchSignature({
      quiescenceDepth,
      useCheckExtensions,
      maxCheckExtensions,
      quietChecksInQ,
    });
    ctx.tt.ensureContext(modelHeader.modelHash || null, searchSig);
    if (options.clearTT) {
      ctx.tt.clear();
      ctx.ordering.clearAll();
    } else {
      ctx.tt.newSearch();
      ctx.tt.resetStats();
      ctx.ordering.resetStats();
      ctx.ordering.ageHistory();
    }

    const repCounts = new Map();
    if (Array.isArray(options.historyKeys)) {
      for (const k of options.historyKeys) {
        repCounts.set(k, (repCounts.get(k) || 0) + 1);
      }
    }
    const rootKey4 = chess.positionKey4(rootState);
    if (!repCounts.has(rootKey4)) {
      repCounts.set(rootKey4, 1);
    }

    const rootStaticEval = evaluator.evaluateState(rootState);
    const rootLegalMoves = chess.generateLegalMoves(rootState);
    const rootInCheck = chess.isInCheck(rootState.board, rootState.turn);

    // Check immediate terminal conditions at root (checkmate precedes 50-move rule)
    let immediateTerminal = null;
    if (rootLegalMoves.length === 0) {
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
      const doneRes = {
        engineVersion: 'v2',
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
        requestedDepth: maxDepth,
        completedDepth: 0,
        maxSelectiveDepth: 0,
        quiescenceDepth,
        nodes: 1,
        nps: 0,
        elapsedMs: Math.round(tm.elapsedMs() * 1000) / 1000,
        stoppedReason: 'terminal',
        terminal: true,
        terminalReason: immediateTerminal.terminalReason,
        aborted: false,
        nodeLimitHit: false,
        timeLimitHit: false,
        partialFallback: false,
        ttStats: ctx.tt.getStats(),
        orderingStats: ctx.ordering.getStats(),
        extensionStats: { checkExtensions: 0, qChecksSearched: 0, qEvasionsSearched: 0 },
        source: 'chessio-neural-v2',
      };
      return {
        isDone: () => true,
        abort: () => doneRes,
        step: () => true,
        finalize: () => doneRes,
      };
    }

    const extStats = {
      checkExtensions: 0,
      qChecksSearched: 0,
      qEvasionsSearched: 0,
    };

    const targetMultiPV = exactRootAllMoves
      ? rootLegalMoves.length
      : (multiPVRaw ? Math.min(multiPVRaw, rootLegalMoves.length) : 1);

    // Pre-order initial root moves once; re-ordered cleanly at each completed depth
    let currentRootMoves = ctx.ordering.orderMoves(rootLegalMoves.slice(), rootState, 0, {
      baselineOnly: !useMoveOrdering,
    });
    const rootMoveSans = new Map();
    for (const m of rootLegalMoves) {
      rootMoveSans.set(m.uci, chess.moveToSAN(rootState, m, rootLegalMoves));
    }

    // -------------------------------------------------------------------------
    // V2 Quiescence Search
    // -------------------------------------------------------------------------
    function quiescenceV2(state, qLeft, ply, alpha, beta, quietChecksLeft) {
      tm.recordPly(ply);
      if (tm.incNodes()) {
        const s = evaluator.evaluateState(state);
        return {
          score: clampLeafEval(s.evalCp),
          pv: [],
          leafWdl: s.wdl,
          leafPly: ply,
          stopped: true,
          repetitionDependent: false,
        };
      }

      const posKey = chess.positionKey4(state);
      const inCheck = chess.isInCheck(state.board, state.turn);

      if (!inCheck && state.halfmove >= 100) {
        return {
          score: 0,
          pv: [],
          leafWdl: { win: 0, draw: 1, loss: 0 },
          leafPly: ply,
          isTerminalDraw: true,
          repetitionDependent: false,
        };
      }
      if ((repCounts.get(posKey) || 0) >= 3) {
        return {
          score: 0,
          pv: [],
          leafWdl: { win: 0, draw: 1, loss: 0 },
          leafPly: ply,
          isTerminalDraw: true,
          repetitionDependent: true,
        };
      }
      if (chess.isInsufficientMaterial(state)) {
        return {
          score: 0,
          pv: [],
          leafWdl: { win: 0, draw: 1, loss: 0 },
          leafPly: ply,
          isTerminalDraw: true,
          repetitionDependent: false,
        };
      }

      // Evasions while in check (no stand-pat allowed)
      if (inCheck) {
        if (qLeft <= 0 || ply >= tm.maxPly) {
          if (!chess.hasAnyLegalMove(state)) {
            return {
              score: -(MATE_SCORE - ply),
              pv: [],
              leafWdl: { win: 0, draw: 0, loss: 1 },
              leafPly: ply,
              isMate: true,
              repetitionDependent: false,
            };
          }
          if (state.halfmove >= 100) {
            return { score: 0, pv: [], leafWdl: { win: 0, draw: 1, loss: 0 }, leafPly: ply, isTerminalDraw: true, repetitionDependent: false };
          }
          const evalRes = evaluator.evaluateState(state);
          return { score: clampLeafEval(evalRes.evalCp), pv: [], leafWdl: evalRes.wdl, leafPly: ply, repetitionDependent: false };
        }

        if (state.halfmove >= 100 && chess.hasAnyLegalMove(state)) {
          return { score: 0, pv: [], leafWdl: { win: 0, draw: 1, loss: 0 }, leafPly: ply, isTerminalDraw: true, repetitionDependent: false };
        }

        const evasions = ctx.ordering.orderMoves(chess.generateLegalMoves(state), state, ply, {
          baselineOnly: !useMoveOrdering,
        });
        if (evasions.length === 0) {
          return {
            score: -(MATE_SCORE - ply),
            pv: [],
            leafWdl: { win: 0, draw: 0, loss: 1 },
            leafPly: ply,
            isMate: true,
            repetitionDependent: false,
          };
        }

        extStats.qEvasionsSearched += 1;
        let bestScore = -INF;
        let bestPv = [];
        let bestWdl = { win: 0, draw: 0, loss: 1 };
        let bestLeafPly = ply;
        let anyRepDep = false;

        for (let i = 0; i < evasions.length; i++) {
          const m = evasions[i];
          const nextState = chess.applyMoveToState(state, m);
          const nextKey = chess.positionKey4(nextState);
          repCounts.set(nextKey, (repCounts.get(nextKey) || 0) + 1);

          const child = quiescenceV2(
            nextState,
            qLeft - 1,
            ply + 1,
            useAlphaBeta ? -beta : -INF,
            useAlphaBeta ? -alpha : INF,
            0
          );

          const prevC = repCounts.get(nextKey) || 1;
          if (prevC <= 1) repCounts.delete(nextKey);
          else repCounts.set(nextKey, prevC - 1);

          if (child.repetitionDependent) anyRepDep = true;
          if (tm.isStopped()) return { score: bestScore > -INF ? bestScore : 0, pv: bestPv, leafWdl: bestWdl, leafPly: bestLeafPly, stopped: true, repetitionDependent: anyRepDep };

          const sc = negateScore(child.score);
          if (sc > bestScore) {
            bestScore = sc;
            bestPv = [m.uci, ...child.pv];
            bestWdl = child.leafWdl;
            bestLeafPly = child.leafPly;
          }
          if (useAlphaBeta) {
            if (sc > alpha) alpha = sc;
            if (alpha >= beta) break;
          }
        }
        return {
          score: bestScore,
          pv: bestPv,
          leafWdl: bestWdl,
          leafPly: bestLeafPly,
          repetitionDependent: anyRepDep,
        };
      }

      // Not in check: compute static stand-pat strictly from Neural evaluator
      const standEval = evaluator.evaluateState(state);
      const standCp = clampLeafEval(standEval.evalCp);
      if (qLeft <= 0 || ply >= tm.maxPly) {
        return {
          score: standCp,
          pv: [],
          leafWdl: standEval.wdl,
          leafPly: ply,
          repetitionDependent: false,
        };
      }

      let bestScore = standCp;
      let bestPv = [];
      let bestWdl = standEval.wdl;
      let bestLeafPly = ply;
      let anyRepDep = false;

      if (useAlphaBeta) {
        if (standCp >= beta) {
          return {
            score: standCp,
            pv: [],
            leafWdl: standEval.wdl,
            leafPly: ply,
            repetitionDependent: false,
          };
        }
        if (standCp > alpha) alpha = standCp;
      }

      // Generate captures and promotions; optionally include horizon quiet checks
      let qMoves;
      if (quietChecksLeft > 0) {
        const allLegal = chess.generateLegalMoves(state);
        qMoves = [];
        for (let i = 0; i < allLegal.length; i++) {
          const m = allLegal[i];
          if (m.captured || m.promo) {
            qMoves.push(m);
          } else {
            const nextTmp = chess.applyMoveToState(state, m);
            if (chess.isInCheck(nextTmp.board, nextTmp.turn)) {
              m._isQuietCheck = true;
              extStats.qChecksSearched += 1;
              qMoves.push(m);
            }
          }
        }
      } else {
        qMoves = chess.generateLegalCapturesAndPromotions(state);
      }

      if (qMoves.length === 0) {
        return {
          score: bestScore,
          pv: bestPv,
          leafWdl: bestWdl,
          leafPly: bestLeafPly,
          repetitionDependent: false,
        };
      }

      ctx.ordering.orderMoves(qMoves, state, ply, { baselineOnly: !useMoveOrdering });

      for (let i = 0; i < qMoves.length; i++) {
        const m = qMoves[i];
        const nextState = chess.applyMoveToState(state, m);
        const nextKey = chess.positionKey4(nextState);
        repCounts.set(nextKey, (repCounts.get(nextKey) || 0) + 1);

        const nextQuietChecks = m._isQuietCheck ? 0 : 0;
        const child = quiescenceV2(
          nextState,
          qLeft - 1,
          ply + 1,
          useAlphaBeta ? -beta : -INF,
          useAlphaBeta ? -alpha : INF,
          nextQuietChecks
        );

        const prevC = repCounts.get(nextKey) || 1;
        if (prevC <= 1) repCounts.delete(nextKey);
        else repCounts.set(nextKey, prevC - 1);

        if (child.repetitionDependent) anyRepDep = true;
        if (tm.isStopped()) return { score: bestScore, pv: bestPv, leafWdl: bestWdl, leafPly: bestLeafPly, stopped: true, repetitionDependent: anyRepDep };

        const sc = negateScore(child.score);
        if (sc > bestScore) {
          bestScore = sc;
          bestPv = [m.uci, ...child.pv];
          bestWdl = child.leafWdl;
          bestLeafPly = child.leafPly;
        }
        if (useAlphaBeta) {
          if (sc > alpha) alpha = sc;
          if (alpha >= beta) break;
        }
      }

      return {
        score: bestScore,
        pv: bestPv,
        leafWdl: bestWdl,
        leafPly: bestLeafPly,
        repetitionDependent: anyRepDep,
      };
    }

    // -------------------------------------------------------------------------
    // Main Negamax Alpha-Beta + TT + Bounded Horizon Check Extensions
    // -------------------------------------------------------------------------
    function negamaxV2(state, depthLeft, ply, alpha, beta, checkExtUsed) {
      if (depthLeft <= 0 || ply >= tm.maxPly) {
        return quiescenceV2(state, quiescenceDepth, ply, alpha, beta, quietChecksInQ);
      }

      tm.recordPly(ply);
      if (tm.incNodes()) {
        const s = evaluator.evaluateState(state);
        return {
          score: clampLeafEval(s.evalCp),
          pv: [],
          leafWdl: s.wdl,
          leafPly: ply,
          stopped: true,
          repetitionDependent: false,
        };
      }

      const posKey = chess.positionKey4(state);
      if ((repCounts.get(posKey) || 0) >= 3) {
        return {
          score: 0,
          pv: [],
          leafWdl: { win: 0, draw: 1, loss: 0 },
          leafPly: ply,
          isTerminalDraw: true,
          repetitionDependent: true,
        };
      }
      if (chess.isInsufficientMaterial(state)) {
        return {
          score: 0,
          pv: [],
          leafWdl: { win: 0, draw: 1, loss: 0 },
          leafPly: ply,
          isTerminalDraw: true,
          repetitionDependent: false,
        };
      }

      const moves = chess.generateLegalMoves(state);
      const inCheck = chess.isInCheck(state.board, state.turn);
      if (moves.length === 0) {
        return {
          score: inCheck ? -(MATE_SCORE - ply) : 0,
          pv: [],
          leafWdl: inCheck ? { win: 0, draw: 0, loss: 1 } : { win: 0, draw: 1, loss: 0 },
          leafPly: ply,
          isMate: inCheck,
          isTerminalDraw: !inCheck,
          repetitionDependent: false,
        };
      }
      if (state.halfmove >= 100) {
        return {
          score: 0,
          pv: [],
          leafWdl: { win: 0, draw: 1, loss: 0 },
          leafPly: ply,
          isTerminalDraw: true,
          repetitionDependent: false,
        };
      }

      const origAlpha = alpha;
      let zob = null;
      let ttMoveCode = 0;

      if (useTT && useAlphaBeta) {
        zob = ttMod.computeZobristKey(state);
        const probeRes = ctx.tt.probe(zob.hi, zob.lo, depthLeft, alpha, beta, ply, {
          halfmove: state.halfmove,
        });
        ttMoveCode = probeRes.moveCode || 0;
        if (probeRes.cutoff && probeRes.score !== null) {
          const hitMoveUci = ttMoveCode ? utils.decodeMoveCodeUci(ttMoveCode) : null;
          return {
            score: probeRes.score,
            pv: hitMoveUci ? [hitMoveUci] : [],
            leafWdl: Math.abs(probeRes.score) >= MATE_THRESHOLD
              ? terminalWdlFromScore(probeRes.score).wdl
              : { win: 1 / 3, draw: 1 / 3, loss: 1 / 3 },
            leafPly: ply,
            fromTT: true,
            repetitionDependent: false,
          };
        }
      }

      ctx.ordering.orderMoves(moves, state, ply, {
        baselineOnly: !useMoveOrdering,
        ttMoveCode,
      });

      let bestScore = -INF;
      let bestMove = null;
      let bestPv = [];
      let bestWdl = { win: 1 / 3, draw: 1 / 3, loss: 1 / 3 };
      let bestLeafPly = ply;
      let anyRepDep = false;

      for (let i = 0; i < moves.length; i++) {
        const m = moves[i];
        const nextState = chess.applyMoveToState(state, m);
        const nextKey = chess.positionKey4(nextState);
        repCounts.set(nextKey, (repCounts.get(nextKey) || 0) + 1);

        // Controlled bounded check extension near main-search horizon
        let nextDepth = depthLeft - 1;
        let nextExt = checkExtUsed;
        if (
          useCheckExtensions &&
          checkExtUsed < maxCheckExtensions &&
          ply < tm.maxPly - 4 &&
          depthLeft <= 2
        ) {
          const givesCheck = chess.isInCheck(nextState.board, nextState.turn);
          if (givesCheck) {
            nextDepth = depthLeft;
            nextExt = checkExtUsed + 1;
            extStats.checkExtensions += 1;
          }
        }

        const child = negamaxV2(
          nextState,
          nextDepth,
          ply + 1,
          useAlphaBeta ? -beta : -INF,
          useAlphaBeta ? -alpha : INF,
          nextExt
        );

        const prevC = repCounts.get(nextKey) || 1;
        if (prevC <= 1) repCounts.delete(nextKey);
        else repCounts.set(nextKey, prevC - 1);

        if (child.repetitionDependent) anyRepDep = true;
        if (tm.isStopped()) {
          return {
            score: bestScore > -INF ? bestScore : 0,
            pv: bestPv,
            leafWdl: bestWdl,
            leafPly: bestLeafPly,
            stopped: true,
            repetitionDependent: anyRepDep,
          };
        }

        const score = negateScore(child.score);
        if (score > bestScore) {
          bestScore = score;
          bestMove = m;
          bestPv = [m.uci, ...child.pv];
          bestWdl = child.leafWdl;
          bestLeafPly = child.leafPly;
        }
        if (useAlphaBeta) {
          if (score > alpha) alpha = score;
          if (alpha >= beta) {
            if (useMoveOrdering) {
              ctx.ordering.recordCutoff({
                move: m,
                moveIndex: i,
                ply,
                turnChar: state.turn,
                depth: depthLeft,
                ttMoveCode,
              });
            }
            break;
          }
        }
      }

      if (useTT && useAlphaBeta && zob && !tm.isStopped()) {
        let bound = TT_BOUND.EXACT;
        if (bestScore <= origAlpha) bound = TT_BOUND.UPPER;
        else if (bestScore >= beta) bound = TT_BOUND.LOWER;
        ctx.tt.store(
          zob.hi,
          zob.lo,
          depthLeft,
          bestScore,
          bound,
          encodeMove(bestMove),
          ply,
          { repetitionDependent: anyRepDep, halfmove: state.halfmove }
        );
      }

      return {
        score: bestScore,
        pv: bestPv,
        leafWdl: bestWdl,
        leafPly: bestLeafPly,
        repetitionDependent: anyRepDep,
      };
    }

    // -------------------------------------------------------------------------
    // Progressive Iterative Deepening State Machine
    // -------------------------------------------------------------------------
    let curDepth = 1;
    let iterRootIdx = 0;
    let iterScores = [];
    let iterAlpha = -INF;
    let iterRepDep = false;

    let lastCompletedSnapshot = null;
    let partialBestEntry = null;
    let finished = false;
    let cachedResult = null;

    function buildIterationRankedEntry(m, san, scoreCp, childStatic, childSearch) {
      const staticChildCp = negateScore(childStatic.evalCp);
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
      return {
        uci: m.uci,
        san,
        scoreCp,
        staticEvalCp: staticChildCp,
        wdl: moveWdl,
        winProbability: moveWinProb,
        pv,
        _move: m,
      };
    }

    function snapshotCompletedIteration(depthDone, rawEntries, isPartial = false) {
      const sorted = rawEntries.slice().sort((a, b) => {
        if (b.scoreCp !== a.scoreCp) return b.scoreCp - a.scoreCp;
        return b.staticEvalCp - a.staticEvalCp;
      });
      const top = sorted[0] || null;
      const sliced = multiPVRaw ? sorted.slice(0, multiPVRaw) : sorted;
      return {
        depth: depthDone,
        isPartial,
        bestMove: top ? top.uci : null,
        evaluationCp: top ? top.scoreCp : clampLeafEval(rootStaticEval.evalCp),
        winProbability: top ? top.winProbability : rootStaticEval.winProbability,
        wdl: top ? top.wdl : rootStaticEval.wdl,
        principalVariation: top ? top.pv : [],
        rankedMoves: sliced.map(({ _move, ...clean }) => clean),
        sortedMoveObjs: sorted.map((e) => e._move),
      };
    }

    function computeRootThreshold() {
      if (!useAlphaBeta || exactRootAllMoves) return -INF;
      if (iterScores.length < targetMultiPV) return -INF;
      const sorted = iterScores.slice().sort((a, b) => b.scoreCp - a.scoreCp);
      return sorted[targetMultiPV - 1].scoreCp;
    }

    function stepOneRootMove() {
      if (finished) return true;
      if (tm.isStopped()) {
        finished = true;
        return true;
      }

      if (iterRootIdx >= currentRootMoves.length) {
        // Completed current iterative deepening depth cleanly!
        tm.markIterationComplete(curDepth);
        lastCompletedSnapshot = snapshotCompletedIteration(curDepth, iterScores, false);

        // Store root EXACT score into TT
        if (useTT && useAlphaBeta && lastCompletedSnapshot.bestMove && !iterRepDep && rootState.halfmove < 90) {
          const rootZob = ttMod.computeZobristKey(rootState);
          const bestM = currentRootMoves.find((m) => m.uci === lastCompletedSnapshot.bestMove);
          ctx.tt.store(
            rootZob.hi,
            rootZob.lo,
            curDepth,
            lastCompletedSnapshot.evaluationCp,
            TT_BOUND.EXACT,
            encodeMove(bestM),
            0,
            { repetitionDependent: false, halfmove: rootState.halfmove }
          );
        }

        const nextDepth = curDepth + 1;
        if (!tm.canStartIteration(nextDepth)) {
          finished = true;
          return true;
        }

        // Advance to next iteration using previous iteration's exact move order & PV!
        curDepth = nextDepth;
        currentRootMoves = lastCompletedSnapshot.sortedMoveObjs.slice();
        iterRootIdx = 0;
        iterScores = [];
        iterAlpha = -INF;
        iterRepDep = false;
        ctx.tt.newSearch();
        ctx.ordering.ageHistory();
        return false;
      }

      const m = currentRootMoves[iterRootIdx++];
      const san = rootMoveSans.get(m.uci) || m.uci;
      const nextState = chess.applyMoveToState(rootState, m);
      const childStatic = evaluator.evaluateState(nextState);
      const nextKey = chess.positionKey4(nextState);
      repCounts.set(nextKey, (repCounts.get(nextKey) || 0) + 1);

      let childSearch;
      const rootAlpha = computeRootThreshold();

      // Extensions at root ply 1 if move gives check near depth 1 horizon
      let childDepth = curDepth - 1;
      let nextExt = 0;
      if (useCheckExtensions && maxCheckExtensions > 0 && curDepth <= 2) {
        if (chess.isInCheck(nextState.board, nextState.turn)) {
          childDepth = curDepth;
          nextExt = 1;
          extStats.checkExtensions += 1;
        }
      }

      if (rootAlpha > -INF && useAlphaBeta) {
        // Null/narrow-window probe around rootAlpha; re-search exact if it enters top-K
        childSearch = negamaxV2(nextState, childDepth, 1, -rootAlpha - 1, -rootAlpha, nextExt);
        if (!tm.isStopped() && negateScore(childSearch.score) > rootAlpha) {
          childSearch = negamaxV2(nextState, childDepth, 1, -INF, INF, nextExt);
        }
      } else {
        childSearch = negamaxV2(nextState, childDepth, 1, -INF, INF, nextExt);
      }

      const prevC = repCounts.get(nextKey) || 1;
      if (prevC <= 1) repCounts.delete(nextKey);
      else repCounts.set(nextKey, prevC - 1);

      if (childSearch.repetitionDependent) iterRepDep = true;

      if (tm.isStopped()) {
        // Never treat a cut-off subtree as completed
        finished = true;
        return true;
      }

      const sc = negateScore(childSearch.score);
      const entry = buildIterationRankedEntry(m, san, sc, childStatic, childSearch);
      iterScores.push(entry);
      if (!partialBestEntry || entry.scoreCp > partialBestEntry.scoreCp) {
        partialBestEntry = entry;
      }
      if (sc > iterAlpha) iterAlpha = sc;
      return false;
    }

    function step(sliceBudgetMs = Infinity) {
      if (finished) return true;
      const sStart = nowMs();
      while (!finished) {
        const done = stepOneRootMove();
        if (done) return true;
        if (sliceBudgetMs < Infinity && (nowMs() - sStart) >= sliceBudgetMs) {
          return false;
        }
      }
      return true;
    }

    function finalize() {
      if (cachedResult) return cachedResult;

      const tmSum = tm.getSummary();
      let snap = lastCompletedSnapshot;
      let partialFallback = false;

      if (!snap) {
        // Depth 1 was stopped before finishing every root move: build safe partial fallback
        partialFallback = true;
        const partialList = iterScores.length > 0
          ? iterScores
          : (partialBestEntry ? [partialBestEntry] : [{
              uci: currentRootMoves[0].uci,
              san: rootMoveSans.get(currentRootMoves[0].uci) || currentRootMoves[0].uci,
              scoreCp: clampLeafEval(rootStaticEval.evalCp),
              staticEvalCp: clampLeafEval(rootStaticEval.evalCp),
              wdl: rootStaticEval.wdl,
              winProbability: rootStaticEval.winProbability,
              pv: [currentRootMoves[0].uci],
              _move: currentRootMoves[0],
            }]);
        snap = snapshotCompletedIteration(0, partialList, true);
      }

      const elapsed = Math.max(0.001, tmSum.elapsedMs);
      const nps = Math.round((tmSum.nodes / elapsed) * 1000);

      cachedResult = {
        engineVersion: 'v2',
        modelVersion: modelHeader.modelVersion || 'CHNN-v1',
        modelHash: modelHeader.modelHash || null,
        fen: normalizedFen,
        bestMove: tm.isAborted() && !lastCompletedSnapshot ? null : snap.bestMove,
        rankedMoves: snap.rankedMoves,
        evaluationCp: snap.evaluationCp,
        staticEvalCp: rootStaticEval.evalCp,
        winProbability: snap.winProbability,
        wdl: snap.wdl,
        principalVariation: snap.principalVariation,
        requestedDepth: tmSum.requestedDepth,
        completedDepth: tmSum.completedDepth,
        maxSelectiveDepth: tmSum.maxSelectiveDepth,
        quiescenceDepth: tmSum.quiescenceDepth,
        searchDepth: tmSum.completedDepth,
        nodes: Math.max(1, tmSum.nodes),
        nps,
        elapsedMs: tmSum.elapsedMs,
        multiPV: multiPVRaw || snap.rankedMoves.length,
        stoppedReason: tmSum.stoppedReason,
        terminal: false,
        terminalReason: null,
        aborted: tm.isAborted(),
        nodeLimitHit: tmSum.nodeLimitHit,
        timeLimitHit: tmSum.timeLimitHit,
        partialFallback,
        ttStats: ctx.tt.getStats(),
        orderingStats: ctx.ordering.getStats(),
        extensionStats: { ...extStats },
        source: 'chessio-neural-v2',
      };
      return cachedResult;
    }

    return {
      isDone: () => finished,
      abort: () => {
        tm.forceAbort('aborted');
        finished = true;
        return finalize();
      },
      step,
      finalize,
    };
  }

  function analyzePositionV2(evaluator, fen, options = {}) {
    const session = createSearchSessionV2(evaluator, fen, options);
    session.step(Infinity);
    return session.finalize();
  }

  /**
   * Unpruned full-width reference minimax (zero alpha-beta cutoffs, zero TT,
   * zero move-ordering pruning) using the exact same V2 leaf/quiescence semantics
   * for mathematical correctness testing at fixed depth.
   */
  function referenceUnprunedSearch(evaluator, fen, options = {}) {
    return analyzePositionV2(evaluator, fen, {
      ...options,
      useAlphaBeta: false,
      useTT: false,
      useMoveOrdering: false,
      exactRootAllMoves: true,
      nodeLimit: options.nodeLimit ?? 1000000,
      maxTimeMs: 0,
    });
  }

  const api = {
    createPersistentSearchContext,
    createSearchSessionV2,
    analyzePositionV2,
    referenceUnprunedSearch,
  };

  if (isNode) {
    module.exports = api;
  }
  const ns = (global.__chessio = global.__chessio || { modules: {} });
  ns.neuralSearchV2 = api;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis);
