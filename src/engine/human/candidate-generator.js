/**
 * src/experimental/candidate-generator.js
 *
 * Stage-1 Two-Tier Plausible Legal Candidate Generator for Chessio Phase 2.
 * Combines Stockfish MultiPV lines (exact anchor evaluations) with fast pure-JS
 * 1-ply SEE / threat / PSQT evaluation over all remaining legal moves.
 * Never receives or accesses actual played moves (no target leakage).
 */
(function (root) {
  'use strict';

  const ns = root.__chessio || (typeof window !== 'undefined' && window.__chessio);
  const exp = root.__chessioExp || (root.__chessioExp = {});
  if (typeof window !== 'undefined') window.__chessioExp = exp;

  function scoreToMoverCP(scoreObj, turn) {
    if (!scoreObj || scoreObj.value == null) return 0;
    const sign = turn === 'b' ? -1 : 1;
    if (scoreObj.type === 'mate') {
      const val = Number(scoreObj.value) * sign;
      if (val === 0) return 0;
      const absV = Math.min(99, Math.abs(val));
      return val > 0 ? Math.max(9000, 10000 - absV * 20) : -Math.max(9000, 10000 - absV * 20);
    }
    return (Number(scoreObj.value) || 0) * sign;
  }

  /**
   * Compute rating-agnostic Stage-1 human plausibility score for ranking
   * legal moves outside Stockfish MultiPV-5.
   * Balances objective move strength (jsCpLoss) with human behavioral priors
   * (captures, checks, development, castling, center, saving attacked pieces).
   */
  function computeStage1Plausibility(m, posCtx) {
    // Lower jsCpLoss is stronger; also grant plausibility for active human-tempting moves
    let p = -0.85 * Math.min(1200, m.jsCpLoss);
    if (m.deliversMate) p += 5000;
    if (m.allowsMateIn1) p -= 1200;
    if (m.isCapture) p += m.isCleanCapture ? 75 : 35;
    if (m.isCheck) p += m.isSafeCheck ? 65 : 30;
    if (m.isCastling) p += 75;
    if (m.isDevelopment) p += 48;
    if (m.isCenterMove) p += 26;
    if (m.isCoreCenter) p += 16;
    if (m.isPromotion) p += 90;
    if (m.isPawnPush) p += posCtx.egBlend > 0.45 && m.isPassedPush ? 60 : 14;
    if (m.savedHangingCP >= 80) p += 55;
    if (m.doubleAttackCount >= 2 && m.destSeeLossCP <= 60) p += 40;
    if (m.attacksEnemyKingZone) p += 14;
    if (m.isQueenTrade) p += 22;
    if (m.piece === 'k' && posCtx.egBlend < 0.35 && !m.isCastling && !posCtx.inCheck) p -= 45;
    if (m.piece === 'k' && posCtx.egBlend >= 0.45 && m.kingEndgameDelta > 0) p += 32;
    // Discourage absurd self-hanging of Q/R without capture compensation
    if (m.destSeeLossCP >= 450 && !m.isCapture && !m.isCheck) p -= 180;
    return p;
  }

  /**
   * Select the deepest self-consistent complete MultiPV iteration when multi-depth
   * engine lines are supplied, preventing truncated high-depth iterations (1-3 lines)
   * from silently discarding complete shallower MultiPV-5 candidate coverage.
   */
  function selectReliableEngineLines(engineLines, legalSetOrCount, options = {}) {
    const raw = Array.isArray(engineLines) ? engineLines : [];
    const targetMultiPV = Math.max(1, Number(options.targetMultiPV) || 5);
    const legalCount = legalSetOrCount instanceof Set
      ? legalSetOrCount.size
      : Math.max(1, Number(legalSetOrCount) || 5);
    const expectedMin = Math.min(targetMultiPV, legalCount);

    if (raw.length === 0) {
      return {
        lines: [],
        selectedDepth: 0,
        isComplete: false,
        expectedMin,
        droppedPartialDepth: null,
      };
    }

    const byDepth = new Map();
    let maxSeenDepth = 0;
    for (let i = 0; i < raw.length; i++) {
      const line = raw[i];
      const uci = line && Array.isArray(line.pv) && line.pv[0]
        ? String(line.pv[0]).toLowerCase()
        : null;
      if (!uci) continue;
      if (legalSetOrCount instanceof Set && !legalSetOrCount.has(uci)) continue;
      const d = Number.isFinite(Number(line.depth)) ? Number(line.depth) : 0;
      if (d > maxSeenDepth) maxSeenDepth = d;
      if (!byDepth.has(d)) byDepth.set(d, new Map());
      const dMap = byDepth.get(d);
      if (!dMap.has(uci)) dMap.set(uci, line);
    }

    const depthsDesc = Array.from(byDepth.keys()).sort((a, b) => b - a);
    for (let i = 0; i < depthsDesc.length; i++) {
      const d = depthsDesc[i];
      const list = Array.from(byDepth.get(d).values());
      if (list.length >= expectedMin) {
        return {
          lines: list,
          selectedDepth: d,
          isComplete: true,
          expectedMin,
          droppedPartialDepth: d < maxSeenDepth ? maxSeenDepth : null,
        };
      }
    }

    // No single depth reached expectedMin: pick deepest depth with the most lines
    let bestDepth = depthsDesc.length ? depthsDesc[0] : 0;
    let bestList = bestDepth !== undefined && byDepth.has(bestDepth)
      ? Array.from(byDepth.get(bestDepth).values())
      : [];
    for (let i = 1; i < depthsDesc.length; i++) {
      const d = depthsDesc[i];
      const list = Array.from(byDepth.get(d).values());
      if (list.length > bestList.length) {
        bestList = list;
        bestDepth = d;
      }
    }

    return {
      lines: bestList,
      selectedDepth: bestDepth,
      isComplete: bestList.length >= expectedMin && expectedMin > 0,
      expectedMin,
      droppedPartialDepth: bestDepth < maxSeenDepth ? maxSeenDepth : null,
    };
  }

  /**
   * Generate Stage-1 candidates for `fen` using `engineLines` + pure-JS evaluation.
   *
   * @param {string} fen
   * @param {Array} engineLines - Stockfish MultiPV lines (white-normalized scores)
   * @param {Object} [options]
   *   - maxCandidates {number}: limit for pruned mode (default Infinity / all legal; pass e.g. 20 or 22 for top-K)
   *   - plausibleThreshold {number|null}: optional plausibility cutoff (retained only if >= floorKeep)
   *   - checkAllowsMateIn1 {boolean}: default true
   *   - targetMultiPV {number}: expected MultiPV width (default 5)
   * @returns {Object} { posCtx, candidates, engineLineCount, bestSfCP }
   */
  function generateCandidates(fen, engineLines, options = {}) {
    const evalFast = exp.evalFast;
    if (!evalFast) throw new Error('chess-eval-fast.js must be loaded before candidate-generator.js');

    const fastRes = evalFast.evaluatePositionAndLegalMoves(fen, {
      checkAllowsMateIn1: options.checkAllowsMateIn1 !== false,
    });
    if (!fastRes || !fastRes.moves || fastRes.moves.length === 0) {
      return { posCtx: fastRes, candidates: [], engineLineCount: 0, bestSfCP: 0 };
    }

    const legalSet = new Set(fastRes.moves.map((m) => m.uci));
    const sfSelection = selectReliableEngineLines(engineLines, legalSet, {
      targetMultiPV: options.targetMultiPV || 5,
    });

    const turn = fastRes.turn;
    const sfMap = new Map();
    let sfRankCounter = 0;
    let bestSfCP = -Infinity;
    let worstSfCP = Infinity;
    let secondSfCP = null;

    for (const line of sfSelection.lines) {
      const uci = line && Array.isArray(line.pv) && line.pv[0] ? String(line.pv[0]).toLowerCase() : null;
      if (!uci || sfMap.has(uci)) continue;
      sfRankCounter++;
      const cp = scoreToMoverCP(line.score, turn);
      if (cp > bestSfCP) bestSfCP = cp;
      if (cp < worstSfCP) worstSfCP = cp;
      if (sfRankCounter === 2) secondSfCP = cp;
      sfMap.set(uci, {
        rank: sfRankCounter,
        moverCP: cp,
        depth: Number(line.depth) || 0,
        pv: line.pv,
        score: line.score,
      });
    }

    const hasSf = sfMap.size > 0;
    if (!hasSf) {
      bestSfCP = fastRes.bestJsRawCP;
      worstSfCP = fastRes.bestJsRawCP;
    }

    const sfSorted = Array.from(sfMap.values()).sort((a, b) => b.moverCP - a.moverCP);
    const sfBestFromSorted = sfSorted.length ? sfSorted[0].moverCP : fastRes.bestJsRawCP;
    const sfWorstFromSorted = sfSorted.length ? sfSorted[sfSorted.length - 1].moverCP : sfBestFromSorted;
    const sfBestMoveCpLossRef = sfSorted.length ? sfBestFromSorted : fastRes.bestJsRawCP;
    const sfSecondGapCP = sfSorted.length >= 2 ? Math.max(0, sfSorted[0].moverCP - sfSorted[1].moverCP) : 0;

    // Best Stockfish move's JS raw score acts as reference for relative JS loss of non-SF moves!
    const bestSfUci = sfSorted.length && sfSorted[0].pv ? String(sfSorted[0].pv[0]).toLowerCase() : null;
    let refJsCP = fastRes.bestJsRawCP;
    if (bestSfUci) {
      const sfMatch = fastRes.moves.find((x) => x.uci === bestSfUci);
      if (sfMatch && !sfMatch.allowsMateIn1) {
        refJsCP = Math.max(sfMatch.jsRawCP, fastRes.bestJsRawCP * 0.4 + sfMatch.jsRawCP * 0.6);
      }
    }

    // Complete 5-line floor vs truncated (<5) MultiPV protection
    const expectedMin = sfSelection.expectedMin;
    const fullTop5Returned = sfMap.size >= expectedMin;
    const engineCompleteness = hasSf ? Math.min(1, sfMap.size / Math.max(1, expectedMin)) : 0;
    const sfTailLossCP = hasSf ? Math.max(0, sfBestFromSorted - sfWorstFromSorted) : 0;
    const nonSfFloorCP = fullTop5Returned ? Math.max(12, sfTailLossCP) : 5;

    const enriched = [];
    for (let i = 0; i < fastRes.moves.length; i++) {
      const m = fastRes.moves[i];
      const sf = sfMap.get(m.uci) || null;
      const inEngine = Boolean(sf);

      // Compute relative JS loss compared to Stockfish's best move's static/1-ply baseline
      const jsDeltaVsSfBest = Math.max(0, refJsCP - m.jsRawCP);
      const jsAnchoredLoss = Math.min(2500, 0.5 * m.jsCpLoss + 0.5 * jsDeltaVsSfBest);

      let moverCP;
      let estCpLoss;
      let provenance;
      if (inEngine) {
        moverCP = sf.moverCP;
        estCpLoss = Math.max(0, sfBestFromSorted - sf.moverCP);
        provenance = 'stockfish';
      } else {
        // Pure JS 1-ply SEE estimate bounded cleanly below Stockfish tail
        estCpLoss = Math.max(nonSfFloorCP, jsAnchoredLoss);
        if (m.deliversMate) estCpLoss = 0; // guard in case Stockfish missed mate in truncated line
        if (m.allowsMateIn1) estCpLoss = Math.max(estCpLoss, 2500);
        moverCP = sfBestMoveCpLossRef - estCpLoss;
        provenance = 'js_1ply';
      }

      const stage1Plausibility = computeStage1Plausibility(m, fastRes);
      enriched.push({
        ...m,
        provenance,
        inEngine,
        sfRank: sf ? sf.rank : null,
        sfMoverCP: sf ? sf.moverCP : null,
        sfDepth: sf ? sf.depth : 0,
        pv: sf ? sf.pv : [m.uci],
        moverCP,
        estCpLoss,
        stage1Plausibility,
        partialEngineImpute: 0,
      });
    }

    // Order cleanly: Stockfish MultiPV moves first (by exact moverCP desc), then remaining legal moves by Stage-1 plausibility desc
    enriched.sort((a, b) => {
      if (a.inEngine !== b.inEngine) return a.inEngine ? -1 : 1;
      if (a.inEngine && b.inEngine) return b.moverCP - a.moverCP;
      return b.stage1Plausibility - a.stage1Plausibility;
    });

    // Partial MultiPV resilience: preserve honest inEngine=false provenance without fabricating
    // artificial in_engine bonuses onto non-SF moves (Phase 2.1 ablation proved inflating
    // partialEngineImpute > 0 degrades 2400+ held-out NLL by shifting probability off MV #1).
    // Instead rely cleanly on nonSfFloorCP = 5, accurate engineCompleteness flags, and
    // selectReliableEngineLines / bounded completeFirst search configs.
    for (let i = 0; i < enriched.length; i++) {
      enriched[i].stage1Rank = i + 1;
    }

    const maxCand = typeof options.maxCandidates === 'number' && options.maxCandidates > 0
      ? options.maxCandidates
      : enriched.length;
    const candidates = enriched.slice(0, maxCand);

    const bestEngineCand = candidates.find((c) => c.inEngine) || candidates[0];
    const sfBestFeat = bestEngineCand || null;
    const nonObviousBest = Boolean(
      hasSf &&
      sfSecondGapCP >= 140 &&
      sfBestFeat &&
      (sfBestFeat.isVerifiedSacrifice || (!sfBestFeat.isCleanCapture && !sfBestFeat.isCheck && sfBestFeat.doubleAttackCount < 2))
    );

    const posCtx = {
      ...fastRes,
      moves: undefined,
      engineLineCount: sfMap.size,
      expectedEngineLines: expectedMin,
      fullTop5Returned,
      engineCompleteness,
      selectedEngineDepth: sfSelection.selectedDepth,
      droppedPartialEngineDepth: sfSelection.droppedPartialDepth,
      bestSfCP: sfBestFromSorted,
      sfSecondGapCP,
      sfBestUci: sfBestFeat ? sfBestFeat.uci : null,
      nonObviousBest,
      sharpTactic: Boolean(
        sfSecondGapCP >= 140 &&
        sfBestFeat &&
        (sfBestFeat.isCapture || sfBestFeat.isCheck || sfBestFeat.doubleAttackCount >= 2 || sfBestFeat.isVerifiedSacrifice)
      ),
    };

    return { posCtx, candidates, allRankedCount: enriched.length };
  }

  exp.candidates = {
    scoreToMoverCP,
    computeStage1Plausibility,
    selectReliableEngineLines,
    generateCandidates,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exp.candidates;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
