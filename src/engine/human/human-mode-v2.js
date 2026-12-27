/**
 * src/experimental/human-mode-v2.js
 *
 * Unified Experimental Two-Stage Continuous Elo Human Mode Selector.
 * Integrates:
 *   Stage 1: chess-eval-fast.js + candidate-generator.js (all legal or top-K plausible)
 *   Stage 2: continuous-elo.js + style-modifiers.js (continuous 400..2400 Elo + 6 styles)
 *
 * Pure JS, deterministic under fixed RNG / seed, strictly read-only toward chessio-v1.0.
 */
(function (root) {
  'use strict';

  const exp = root.__chessioExp || (root.__chessioExp = {});
  if (typeof window !== 'undefined') window.__chessioExp = exp;

  function mulberry32(a) {
    let t = a >>> 0;
    return function () {
      t += 0x6D2B79F5;
      let r = Math.imul(t ^ (t >>> 15), 1 | t);
      r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
  }

  function makeSeededRng(seed) {
    if (typeof seed === 'number' && Number.isFinite(seed)) {
      return mulberry32(Math.floor(seed));
    }
    return Math.random;
  }

  // Keep the human model's relative preferences, but only among defensible
  // moves. These limits are coaching heuristics, not a rating calibration.
  function protectDistribution(moves, elo) {
    const mates = moves.filter(m => m.deliversMate);
    const safe = moves.filter(m => !m.allowsMateIn1);
    const pool = safe.length ? safe : moves;
    const searched = pool.filter(m => m.inEngine);
    const choices = mates.length ? mates : searched.length ? searched : pool;
    const best = Math.min(...choices.map(m => m.estCpLoss));
    const limit = 125 - 80 * (elo - 400) / 2000;
    const allowed = new Set(choices.filter(m => m.estCpLoss - best <= limit));
    let total = 0;
    for (const m of moves) {
      if (!allowed.has(m)) m.probability = 0;
      total += m.probability;
    }
    for (const m of moves) {
      m.probability = total > 0 ? m.probability / total : Number(allowed.has(m)) / allowed.size;
    }
  }

  // Evaluate the full distribution before sampling.
  function scorePosition(fen, engineLines, options = {}) {
    const cg = exp.candidates;
    const eloMod = exp.elo;
    const stylesMod = exp.styles;
    if (!cg || !eloMod || !stylesMod) {
      throw new Error('Stage 1/2 experimental modules not loaded');
    }

    const elo = eloMod.normalizeElo(options.elo != null ? options.elo : options.customRating);
    const style = stylesMod.getStyleProfile(options.style);

    const s1 = cg.generateCandidates(fen, engineLines, {
      maxCandidates: options.maxCandidates,
      checkAllowsMateIn1: options.checkAllowsMateIn1,
    });

    if (!s1 || !s1.candidates || s1.candidates.length === 0) {
      return null;
    }

    const styleAdj = new Array(s1.candidates.length);
    for (let i = 0; i < s1.candidates.length; i++) {
      styleAdj[i] = stylesMod.computeStyleAdjustment(s1.candidates[i], s1.posCtx, elo, style.id);
      // Protection narrows the pool to searched moves. Restore contrast between
      // sound alternatives without relaxing the loss cap or changing Balanced.
      if (options.blunderGuard && s1.candidates[i].inEngine) styleAdj[i] *= 1.75;
    }

    const dist = eloMod.computeMoveDistribution(s1.posCtx, s1.candidates, elo, styleAdj, {
      style: style.id,
      clockSec: options.clockSec,
      params: options.params,
    });

    const scored = s1.candidates.map((c, idx) => ({
      ...c,
      styleLogit: styleAdj[idx],
      baseLogit: dist.baseLogits[idx],
      totalLogit: dist.totalLogits[idx],
      probability: dist.probs[idx],
    }));
    if (options.blunderGuard) protectDistribution(scored, elo);

    return {
      fen,
      elo,
      style: style.id,
      posCtx: s1.posCtx,
      allLegalCount: s1.allRankedCount,
      keptCandidateCount: scored.length,
      slipRate: dist.slipRate,
      effTemp: dist.effTemp,
      candidates: scored,
      eloProfile: eloMod.describeEloProfile(elo, options.params),
    };
  }

  /**
   * Two-stage continuous Elo move selection (deterministic when `options.rng` or `options.seed` is provided).
   */
  function selectHumanMoveV2(fen, engineLines, options = {}) {
    const res = scorePosition(fen, engineLines, options);
    if (!res || !res.candidates.length) return null;

    const rng = typeof options.rng === 'function'
      ? options.rng
      : makeSeededRng(options.seed);

    const r = rng();
    let acc = 0;
    let picked;
    for (let i = 0; i < res.candidates.length; i++) {
      if (res.candidates[i].probability <= 0) continue;
      picked = res.candidates[i]; // last positive entry absorbs rounding error
      acc += res.candidates[i].probability;
      if (r < acc) break;
    }

    // Sort view copy by selection probability descending for diagnostic presentation
    const byProb = res.candidates.slice().sort((a, b) => b.probability - a.probability);
    const rankInModel = byProb.findIndex((c) => c.uci === picked.uci) + 1;
    const ns = root.__chessio || (typeof window !== 'undefined' && window.__chessio);
    const pickedSan = picked.san || (ns && ns.chess ? ns.chess.moveToSAN(fen, picked.uci) : picked.uci);

    return {
      selectedMove: picked.uci,
      san: pickedSan,
      pv: picked.pv,
      provenance: picked.provenance,
      probability: picked.probability,
      estCpLoss: picked.estCpLoss,
      sfMoverCP: picked.sfMoverCP,
      elo: res.elo,
      style: res.style,
      candidates: byProb,
      posCtx: res.posCtx,
      meta: {
        blunderGuard: Boolean(options.blunderGuard),
        elo: res.elo,
        style: res.style,
        depthCapRecommended: res.eloProfile.depthCap,
        recommendedSearch: res.eloProfile.recommendedSearch,
        regionConfidence: res.eloProfile.regionConfidence,
        allLegalCount: res.allLegalCount,
        keptCandidateCount: res.keptCandidateCount,
        engineLineCount: res.posCtx.engineLineCount,
        fullTop5Returned: res.posCtx.fullTop5Returned,
        engineCompleteness: res.posCtx.engineCompleteness,
        selectedEngineDepth: res.posCtx.selectedEngineDepth,
        inEngine: picked.inEngine,
        sfRank: picked.sfRank,
        modelRank: rankInModel,
        topProbMove: byProb[0].uci,
        slipRate: res.slipRate,
        effTemp: res.effTemp,
      },
    };
  }

  exp.humanV2 = {
    mulberry32,
    scorePosition,
    selectHumanMoveV2,
    normalizeElo: (e) => exp.elo.normalizeElo(e),
    describeEloProfile: (e, p) => exp.elo.describeEloProfile(e, p),
    getStyleProfile: (s) => exp.styles.getStyleProfile(s),
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exp.humanV2;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
