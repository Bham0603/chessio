/**
 * src/experimental/continuous-elo.js
 *
 * Phase 2 Continuous Elo Behavioral Model (400..2400 Elo, default 1200, any integer).
 * Replaces old 5 discrete presets with an interpretable smooth Elo-conditioned
 * multinomial logit + controlled human-slip mixture model.
 *
 * Exact runtime feature vector is shared cleanly between calibration fitting and inference
 * (zero train/serve skew). Parameters load from model/continuous_elo_params.json (or options.params).
 */
(function (root) {
  'use strict';

  const exp = root.__chessioExp || (root.__chessioExp = {});
  if (typeof window !== 'undefined') window.__chessioExp = exp;

  const MIN_ELO = 400;
  const MAX_ELO = 2400;
  const DEFAULT_ELO = 1200;

  const FEATURE_NAMES = [
    'sf_top1',
    'sf_rank_recip',
    'in_engine',
    'loss_sf_lin',
    'loss_sf_log',
    'loss_js_lin',
    'loss_js_log',
    'endgame_loss_int',
    'sharp_top1_int',
    'nonobvious_top1_int',
    'dest_hang_log',
    'ally_hang_log',
    'ignored_pre_hang',
    'allows_mate_in_1',
    'delivers_mate',
    'is_clean_capture',
    'is_losing_capture',
    'is_check',
    'is_castling',
    'is_queen_trade',
    'is_development',
    'is_center',
    'is_pawn_push',
    'is_double_attack',
    'is_endgame_king_adv',
    'saved_hanging',
    'js_plausibility',
  ];

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  /**
   * Clamp and normalize user Elo to an exact integer in [400, 2400] (default 1200).
   */
  function normalizeElo(rawElo) {
    const n = Number(rawElo);
    if (!Number.isFinite(n)) return DEFAULT_ELO;
    return clamp(Math.round(n), MIN_ELO, MAX_ELO);
  }

  /**
   * Continuous normalized coordinate u ∈ [0, 1] across [400, 2400].
   */
  function eloToU(elo) {
    return (normalizeElo(elo) - MIN_ELO) / (MAX_ELO - MIN_ELO);
  }

  /**
   * Recommended Stockfish search depth budget as a continuous function of Elo (12..18).
   */
  function getContinuousDepthCap(elo) {
    const u = eloToU(elo);
    return Math.round(12 + 6 * u);
  }

  /**
   * Extract the exact 27-dimensional feature vector for candidate `cand` inside `posCtx`.
   * Identical logic used during offline parameter fitting and live inference when full Top-5
   * is available; cleanly attenuates artificial in_engine cliff under partial timeouts.
   */
  function extractCandidateFeatures(posCtx, cand) {
    const partialImpute = (posCtx && posCtx.engineCompleteness > 0 && posCtx.engineCompleteness < 1 && !cand.inEngine)
      ? clamp(cand.partialEngineImpute || 0, 0, 0.85)
      : 0;
    const inEng = cand.inEngine ? 1 : partialImpute;
    const sfRank = cand.sfRank || 0;
    const sfTop1 = (cand.inEngine && sfRank === 1) ? 1 : 0;
    const sfRankRecip = (cand.inEngine && sfRank >= 1) ? (1 / sfRank) : (partialImpute > 0 ? 0.20 * partialImpute : 0);
    const lossCapped = Math.min(8, Math.max(0, cand.estCpLoss || 0) / 100);
    const lossSfLin = inEng * lossCapped;
    const lossSfLog = inEng * Math.log1p(Math.max(0, cand.estCpLoss || 0) / 40);
    const lossJsLin = (1 - inEng) * lossCapped;
    const lossJsLog = (1 - inEng) * Math.log1p(Math.max(0, cand.estCpLoss || 0) / 50);
    const egLossInt = (posCtx.egBlend || 0) * Math.log1p(Math.max(0, cand.estCpLoss || 0) / 50);
    const sharpTop1Int = (posCtx.sharpTactic && sfTop1) ? 1 : 0;
    const nonObvTop1Int = (posCtx.nonObviousBest && sfTop1) ? 1 : 0;
    const destHangLog = (!cand.deliversMate && (cand.destSeeLossCP || 0) >= 60)
      ? Math.log1p(cand.destSeeLossCP / 100)
      : 0;
    const allyHangLog = (!cand.deliversMate && (cand.newlyExposedOtherCP || 0) >= 80)
      ? Math.log1p(cand.newlyExposedOtherCP / 100)
      : 0;
    const ignoredPreHang = (cand.ignoredPreHangingCP || 0) >= 150 ? 1 : 0;
    const allowsMate1 = cand.allowsMateIn1 ? 1 : 0;
    const deliversMate = cand.deliversMate ? 1 : 0;
    const isCleanCap = cand.isCleanCapture ? 1 : 0;
    const isLosingCap = cand.isLosingCapture ? 1 : 0;
    const isCheck = cand.isCheck ? 1 : 0;
    const isCastling = cand.isCastling ? 1 : 0;
    const isQueenTrade = cand.isQueenTrade ? 1 : 0;
    const isDev = cand.isDevelopment ? 1 : 0;
    const isCenter = cand.isCenterMove ? 1 : 0;
    const isPawnPush = cand.isPawnPush ? 1 : 0;
    const isDblAtk = ((cand.doubleAttackCount || 0) >= 2 && (cand.destSeeLossCP || 0) <= 60) ? 1 : 0;
    const isEgKingAdv = ((cand.kingEndgameDelta || 0) > 0 && (posCtx.egBlend || 0) >= 0.4) ? 1 : 0;
    const savedHanging = (cand.savedHangingCP || 0) >= 80 ? 1 : 0;
    const jsPlaus = !cand.inEngine
      ? clamp(((cand.stage1Plausibility || 0) + 80) / 120, -3, 2) * (1 - partialImpute * 0.5)
      : 0;

    return [
      sfTop1,
      sfRankRecip,
      inEng,
      lossSfLin,
      lossSfLog,
      lossJsLin,
      lossJsLog,
      egLossInt,
      sharpTop1Int,
      nonObvTop1Int,
      destHangLog,
      allyHangLog,
      ignoredPreHang,
      allowsMate1,
      deliversMate,
      isCleanCap,
      isLosingCap,
      isCheck,
      isCastling,
      isQueenTrade,
      isDev,
      isCenter,
      isPawnPush,
      isDblAtk,
      isEgKingAdv,
      savedHanging,
      jsPlaus,
    ];
  }

  // Fallback interpretable prior parameters (overridden when calibrated JSON is loaded)
  const DEFAULT_FALLBACK_WEIGHTS = Object.fromEntries(
    FEATURE_NAMES.map((name) => [name, [0, 0, 0]])
  );
  Object.assign(DEFAULT_FALLBACK_WEIGHTS, {
    sf_top1: [0.25, 0.35, 0.2],
    sf_rank_recip: [0.8, 0.8, 0.2],
    in_engine: [0.6, 0.9, 0.2],
    loss_sf_lin: [-0.45, -1.2, -0.6],
    loss_sf_log: [-0.55, -1.1, -0.5],
    loss_js_lin: [-0.25, -0.6, -0.3],
    loss_js_log: [-0.35, -0.85, -0.4],
    dest_hang_log: [-0.3, -0.9, -0.4],
    ally_hang_log: [-0.25, -0.75, -0.3],
    allows_mate_in_1: [-2.0, -5.0, -1.5],
    delivers_mate: [3.0, 4.0, 1.0],
    is_clean_capture: [0.3, -0.05, 0],
    is_castling: [0.6, 0.2, 0],
    saved_hanging: [0.3, 0.6, 0.1],
  });

  let activeParams = {
    version: 'fallback-prior',
    weights: DEFAULT_FALLBACK_WEIGHTS, // { featName: [b0, b1, b2] } for basis [1, u, u^2]
    logitTempPoly: [1.0, 0.0, 0.0],    // smooth continuous temperature calibration in logit space
    slipParams: {
      baseRatePoly: [0.04, -0.035, 0.0], // controlled slip rate by u ∈ [0,1]
      endgameBoost: 0.025,
      tacticalBoost: 0.015,
      clockLowBoost: 0.03,
      slipMinLoss: 90,
      slipMaxLoss: 950,
    },
    boundaryUncertainty: {
      sparseLowUpper: 599,
      sparseHighLower: 2300,
    },
  };

  function setModelParams(params) {
    if (!params || typeof params !== 'object') throw new Error('Invalid continuous Elo params object');
    activeParams = params;
  }

  function getModelParams() {
    return activeParams;
  }

  function evalPoly3(poly, u) {
    if (!Array.isArray(poly)) return 0;
    return (poly[0] || 0) + (poly[1] || 0) * u + (poly[2] || 0) * u * u;
  }

  /**
   * Compute weight vector w(E) of length FEATURE_NAMES.length for any continuous integer Elo E.
   */
  function getWeightsAtElo(elo, paramsOverride) {
    const p = paramsOverride || activeParams;
    const u = eloToU(elo);
    const wObj = p.weights || DEFAULT_FALLBACK_WEIGHTS;
    const vec = new Array(FEATURE_NAMES.length);
    for (let i = 0; i < FEATURE_NAMES.length; i++) {
      vec[i] = evalPoly3(wObj[FEATURE_NAMES[i]], u);
    }
    return vec;
  }

  /**
   * Recommend reliable Stockfish search budget & completion policy (Phase 2.1 timeout fix):
   * Avoids unguarded high-depth truncation (which dropped 61.5% of MultiPV-5 lines at d18)
   * by enforcing complete-iteration-first selection and bounded movetimes.
   */
  function getRecommendedSearchConfig(rawElo, options = {}) {
    const elo = normalizeElo(rawElo);
    const u = eloToU(elo);
    const profile = options.latencyProfile === 'balanced_depth16' ? 'balanced_depth16' : 'fast_complete';
    if (profile === 'balanced_depth16') {
      return {
        profile: 'complete_first_d16',
        elo,
        targetMultiPV: 5,
        depthCap: Math.round(12 + 4 * u), // 12..16
        movetimeMs: Math.round(700 + 800 * u), // 700..1500ms
        completeFirst: true,
        rescueDepth: 12,
        rescueMovetimeMs: 900,
      };
    }
    return {
      profile: 'adaptive_complete_d14',
      elo,
      targetMultiPV: 5,
      depthCap: Math.round(11 + 3 * u), // 11..14 (100% complete MultiPV-5 ~510ms mean in bench)
      movetimeMs: 900,
      completeFirst: true,
      rescueDepth: 12,
      rescueMovetimeMs: 900,
    };
  }

  /**
   * Summarize continuous Elo operating parameters & uncertainty banner (no fixed presets!).
   */
  function describeEloProfile(rawElo, paramsOverride) {
    const elo = normalizeElo(rawElo);
    const u = eloToU(elo);
    const p = paramsOverride || activeParams;
    const slip = p.slipParams || {};
    const baseSlip = clamp(evalPoly3(slip.baseRatePoly || [0.03, -0.02, 0], u), 0.0, 0.25);
    const tempScale = clamp(evalPoly3(p.logitTempPoly || [1, 0, 0], u), 0.45, 2.2);
    const depthCap = getContinuousDepthCap(elo);
    const recommendedSearch = getRecommendedSearchConfig(elo);

    let regionConfidence = 'high';
    let uncertaintyNote = 'Dense Lichess standard-pool calibration support (Rapid/Blitz/Classical).';
    if (elo < 600) {
      regionConfidence = 'sparse_boundary_low';
      uncertaintyNote = 'Lower-boundary sparse data (<600 Lichess Elo); smoothed continuously from adjacent games with wider CI.';
    } else if (elo >= 2300) {
      regionConfidence = 'sparse_boundary_high';
      uncertaintyNote = 'Upper-boundary / Classical-sparse Lichess region (>=2300 Elo); do not treat as 1:1 FIDE Elo.';
    }

    return {
      elo,
      u: Math.round(u * 10000) / 10000,
      depthCap,
      recommendedSearch,
      logitTemp: Math.round(tempScale * 1000) / 1000,
      baseSlipRate: Math.round(baseSlip * 10000) / 10000,
      regionConfidence,
      uncertaintyNote,
      calibrationSource: p.version || 'uncalibrated',
    };
  }

  /**
   * Compute full probability distribution across `candidates` given `posCtx`, continuous `elo`,
   * style adjustment array, and optional `clockSec`.
   */
  function computeMoveDistribution(posCtx, candidates, eloRaw, styleAdjustments, options = {}) {
    const p = options.params || activeParams;
    const elo = normalizeElo(eloRaw);
    const u = eloToU(elo);
    const wVec = getWeightsAtElo(elo, p);
    const styles = exp.styles;
    const styleProf = (styles && styles.getStyleProfile(options.style)) || { id: 'balanced', tempDelta: 0, oversightMult: 1, slipMult: 1 };

    const baseTemp = clamp(evalPoly3(p.logitTempPoly || [1, 0, 0], u), 0.45, 2.2);
    const effTemp = clamp(baseTemp * (1 + (styleProf.tempDelta || 0)), 0.40, 2.4);

    const n = candidates.length;
    if (n === 0) return { probs: [], baseLogits: [], totalLogits: [], slipRate: 0 };

    const baseLogits = new Array(n);
    const totalLogits = new Array(n);

    // Optional tactical-oversight reduction at higher tactical style or lower Elo
    for (let i = 0; i < n; i++) {
      const cand = candidates[i];
      const feats = cand._featVec || (cand._featVec = extractCandidateFeatures(posCtx, cand));
      let s = 0;
      for (let k = 0; k < feats.length; k++) s += wVec[k] * feats[k];

      // Tactical stylist reduces hidden-tactic oversight gap mildly without shifting strength across quiet moves
      if (styleProf.oversightMult !== 1 && posCtx.sharpTactic && cand.inEngine && cand.sfRank === 1 && wVec[8] !== 0) {
        s += (1 - styleProf.oversightMult) * Math.max(0, 0.35 * (1 - u));
      }

      const styleAdj = Array.isArray(styleAdjustments) ? (styleAdjustments[i] || 0) : 0;
      baseLogits[i] = s;
      totalLogits[i] = (s + styleAdj) / effTemp;
    }

    // Core Softmax probabilities
    let maxL = -Infinity;
    for (let i = 0; i < n; i++) if (totalLogits[i] > maxL) maxL = totalLogits[i];
    const coreProbs = new Array(n);
    let coreSum = 0;
    for (let i = 0; i < n; i++) {
      const w = Math.exp(Math.max(-35, totalLogits[i] - maxL));
      coreProbs[i] = w;
      coreSum += w;
    }
    for (let i = 0; i < n; i++) coreProbs[i] /= coreSum;

    // Controlled Human Imperfection / Plausible-Slip Mixture
    const sp = p.slipParams || {};
    let slipRate = clamp(evalPoly3(sp.baseRatePoly || [0.02, -0.02, 0], u), 0, 0.25);
    slipRate *= clamp(styleProf.slipMult || 1, 0.85, 1.15);
    if (posCtx.egBlend > 0.35) slipRate += (sp.endgameBoost || 0) * posCtx.egBlend * (1 - 0.65 * u);
    if (posCtx.sharpTactic) slipRate += (sp.tacticalBoost || 0) * (1 - 0.7 * u);
    if (typeof options.clockSec === 'number' && options.clockSec <= 30) {
      slipRate += (sp.clockLowBoost || 0) * (1 - 0.4 * u);
    }
    slipRate = clamp(slipRate, 0, 0.28);

    // Slip weights target human-tempting suboptimal/blunder moves (`slipMinLoss .. slipMaxLoss`)
    const slipMin = sp.slipMinLoss != null ? sp.slipMinLoss : 80;
    const slipMax = (sp.slipMaxLoss != null ? sp.slipMaxLoss : 950) * (0.45 + 0.55 * (1 - 0.5 * u));
    const slipWeights = new Array(n);
    let slipWeightSum = 0;
    for (let i = 0; i < n; i++) {
      const c = candidates[i];
      if (c.allowsMateIn1 && u > 0.35) {
        slipWeights[i] = 0;
        continue;
      }
      if (c.estCpLoss >= slipMin && c.estCpLoss <= slipMax) {
        // Plausible human error weighted by Stage-1 human attractiveness (captures/checks/non-SF actives)
        const plausBonus = Math.exp(clamp(((c.stage1Plausibility || 0) + 180) / 160, -4, 3));
        slipWeights[i] = plausBonus;
        slipWeightSum += plausBonus;
      } else {
        slipWeights[i] = 0;
      }
    }

    const probs = new Array(n);
    if (slipRate > 0 && slipWeightSum > 0) {
      for (let i = 0; i < n; i++) {
        probs[i] = (1 - slipRate) * coreProbs[i] + slipRate * (slipWeights[i] / slipWeightSum);
      }
    } else {
      for (let i = 0; i < n; i++) probs[i] = coreProbs[i];
      slipRate = 0;
    }

    return { probs, coreProbs, baseLogits, totalLogits, slipRate, effTemp, elo };
  }

  exp.elo = {
    MIN_ELO,
    MAX_ELO,
    DEFAULT_ELO,
    FEATURE_NAMES,
    normalizeElo,
    eloToU,
    getContinuousDepthCap,
    getRecommendedSearchConfig,
    extractCandidateFeatures,
    setModelParams,
    getModelParams,
    getWeightsAtElo,
    describeEloProfile,
    computeMoveDistribution,
  };

  if (root.__chessio && root.__chessio.humanEloParams) {
    setModelParams(root.__chessio.humanEloParams);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exp.elo;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
