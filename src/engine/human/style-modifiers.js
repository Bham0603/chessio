/**
 * src/experimental/style-modifiers.js
 *
 * Phase 2 Interpretable Style Modifiers (Balanced, Aggressive, Defensive, Positional, Tactical, Risky).
 * Designed cleanly in log-odds units with SEE-verified chess features (no naive sacMargin artifacts)
 * and an Elo-conditioned soundness gate so style modifiers NEVER collapse high-Elo skill identity
 * (e.g., 2000 Aggressive and 2000 Defensive stay close to ~2000 Elo strength while clearly diverging
 * in play preferences).
 */
(function (root) {
  'use strict';

  const exp = root.__chessioExp || (root.__chessioExp = {});
  if (typeof window !== 'undefined') window.__chessioExp = exp;

  const STYLE_DEFS = {
    balanced: {
      id: 'balanced',
      label: 'Balanced',
      description: 'Natural human decision-making for the target rating without directional bias.',
      tempDelta: 0.0,
      oversightMult: 1.0,
      slipMult: 1.0,
    },
    aggressive: {
      id: 'aggressive',
      label: 'Aggressive',
      description: 'Prioritizes king-zone attacks, forward storm space, and keeping queens on.',
      tempDelta: 0.05,
      oversightMult: 1.0,
      slipMult: 1.03,
    },
    defensive: {
      id: 'defensive',
      label: 'Defensive',
      description: 'Prioritizes castling, king shelter, rescuing hanging pieces, and sound simplifications.',
      tempDelta: 0.03,
      oversightMult: 1.02,
      slipMult: 0.98,
    },
    positional: {
      id: 'positional',
      label: 'Positional',
      description: 'Prioritizes central control, minor development, pawn structure, and endgame king activity.',
      tempDelta: -0.02,
      oversightMult: 0.99,
      slipMult: 0.97,
    },
    tactical: {
      id: 'tactical',
      label: 'Tactical',
      description: 'Prioritizes double attacks, SEE-positive captures, forcing checks, and sharper tactics.',
      tempDelta: 0.01,
      oversightMult: 0.85,
      slipMult: 0.98,
    },
    risky: {
      id: 'risky',
      label: 'Risky',
      description: 'Favors sharp double-edged complications and dynamic imbalances within rating bounds.',
      tempDelta: 0.08,
      oversightMult: 1.03,
      slipMult: 1.06,
    },
  };

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function getStyleProfile(styleId) {
    const k = String(styleId || 'balanced').toLowerCase().trim();
    return STYLE_DEFS[k] || STYLE_DEFS.balanced;
  }

  /**
   * Elo-dependent soundness gate: prevents Aggressive or Risky style biases
   * from promoting outright blunders at medium/high ratings while still permitting
   * sharp ~0-90 cp dynamic choices at 2000+ Elo.
   */
  function computeSoundnessGate(estCpLoss, elo, styleId) {
    const u = clamp((elo - 400) / 2000, 0, 1); // 0 at 400, 0.4 at 1200, 0.8 at 2000, 1.0 at 2400
    // Free band of near-equal moves that never trigger soundness suppression
    const freeBand = 160 * (1 - 0.82 * u); // ~160 cp at 400 -> ~55 at 2000 -> ~29 at 2400
    const decayScale = 220 * (1 - 0.72 * u) + 35; // ~255 at 400 -> ~114 at 2000 -> ~97 at 2400
    const excess = Math.max(0, (estCpLoss || 0) - freeBand);
    const gate = Math.exp(-excess / decayScale);
    // Defensive applies slightly tighter blunder aversion across the board
    if (styleId === 'defensive') return Math.min(1, gate * (1.0 - 0.05 * u));
    return gate;
  }

  /**
   * Raw feature affinity in dimensionless log-odds units (typically [-1.2, +1.5])
   * before Elo soundness gating.
   */
  function computeRawStyleLogit(cand, posCtx, styleId) {
    if (!styleId || styleId === 'balanced') return 0;

    let logit = 0;
    const eg = posCtx ? (posCtx.egBlend || 0) : 0;
    const aheadMat = posCtx ? (posCtx.moverMaterialLead >= 200) : false;

    if (styleId === 'aggressive') {
      // King-zone storm & initiative; avoids premature queen trades / slow retreats, without mimicking Tactical capture-heavy checks
      if (cand.attacksEnemyKingZone) logit += 0.78;
      if (cand.isPawnPush && (cand.attacksEnemyKingZone || cand.isPassedPush)) logit += 0.34;
      if (cand.isSafeCheck) logit += 0.34;
      else if (cand.isCheck) logit += 0.16;
      if (cand.isCleanCapture && cand.attacksEnemyKingZone) logit += 0.20;
      else if (cand.isCleanCapture) logit += 0.06;
      if (cand.isCoreCenter) logit += 0.18;
      if (cand.isDevelopment && eg < 0.35) logit += 0.16;
      if (cand.isVerifiedSacrifice && cand.destSeeLossCP <= 180 && (cand.attacksEnemyKingZone || cand.isCheck)) logit += 0.32;
      if (cand.isQueenTrade && !aheadMat) logit -= 0.72;
      if (cand.isCastling) logit -= 0.26;
    } else if (styleId === 'defensive') {
      // King safety, prophylactic solidity & trade-downs while preserving target Elo strength parity (avoids artificial blunder filter)
      if (cand.isCastling) logit += 0.95;
      if (cand.savedHangingCP >= 80) logit += 0.52;
      if (cand.isQueenTrade) logit += aheadMat ? 0.78 : 0.48;
      if (cand.destSeeLossCP <= 10 && cand.newlyExposedOtherCP <= 10 && !cand.attacksEnemyKingZone && !cand.isCheck) logit += 0.22;
      if (cand.shieldBroken) logit -= 0.65;
      if (cand.isVerifiedSacrifice) logit -= 0.68;
      if (cand.attacksEnemyKingZone && !cand.isCleanCapture) logit -= 0.18;
      if (cand.destSeeLossCP >= 120 && !cand.isQueenTrade) logit -= 0.22;
      if (cand.newlyExposedOtherCP >= 120) logit -= 0.22;
    } else if (styleId === 'positional') {
      if (cand.isCoreCenter) logit += 0.52;
      else if (cand.isCenterMove) logit += 0.34;
      if (cand.isDevelopment && eg < 0.45) logit += 0.46;
      if (cand.isCastling) logit += 0.26;
      if (cand.isPassedPush && eg >= 0.35) logit += 0.42;
      if (cand.kingEndgameDelta > 0 && eg >= 0.45) logit += 0.42;
      if (cand.createsDoubled) logit -= 0.50;
      if (cand.shieldBroken) logit -= 0.38;
      if (cand.isVerifiedSacrifice) logit -= 0.42;
      if (cand.isCheck && !cand.deliversMate && !cand.isCleanCapture && cand.doubleAttackCount < 2) logit -= 0.28;
    } else if (styleId === 'tactical') {
      // Distinct combinative piece-tactics: forks, double attacks, SEE-positive captures, forcing checks, promotions, tension retention
      if (cand.doubleAttackCount >= 2 && cand.destSeeLossCP <= 80) logit += 1.25;
      else if (cand.doubleAttackCount === 1 && cand.destSeeLossCP <= 40 && !cand.isPawnPush) logit += 0.48;
      if (cand.isCleanCapture) logit += 0.72;
      if (cand.isSafeCheck) logit += 0.68;
      else if (cand.isCheck) logit += 0.34;
      if (cand.isPromotion) logit += 0.65;
      if (cand.savedHangingCP >= 80 && (cand.isCleanCapture || cand.isCheck || cand.doubleAttackCount >= 1)) logit += 0.42;
      // Gently penalize slow passive non-forcing quiet moves when combinative tension is on
      if (!cand.isCapture && !cand.isCheck && (cand.doubleAttackCount || 0) === 0 && !cand.isPromotion && (cand.savedHangingCP || 0) < 80) {
        logit -= 0.24;
      }
      if (cand.isQueenTrade && !aheadMat && (cand.doubleAttackCount || 0) === 0) logit -= 0.25;
    } else if (styleId === 'risky') {
      // Dynamic sharp imbalance without purely blind suicide
      if (cand.isVerifiedSacrifice && cand.destSeeLossCP <= 220) logit += 0.65;
      if (cand.attacksEnemyKingZone) logit += 0.46;
      if (cand.isPawnPush && !cand.shieldBroken) logit += 0.28;
      if (cand.doubleAttackCount >= 2) logit += 0.36;
      if (cand.isCheck && !cand.deliversMate) logit += 0.22;
      if (cand.shieldBroken) logit += 0.16; // willing to push king pawns / create chaos
      if (cand.isQueenTrade && !aheadMat) logit -= 0.72;
      if (cand.isCastling) logit -= 0.40;
    }

    return logit;
  }

  /**
   * Compute final style logit adjustment for a candidate move at target `elo`.
   */
  function computeStyleAdjustment(cand, posCtx, elo, styleId) {
    const style = getStyleProfile(styleId);
    if (style.id === 'balanced') return 0;
    if (cand.deliversMate) return style.id === 'tactical' || style.id === 'aggressive' ? 0.3 : 0;
    if (cand.allowsMateIn1) return style.id === 'defensive' ? -0.8 : 0;

    const rawLogit = computeRawStyleLogit(cand, posCtx, style.id);
    if (rawLogit === 0) return 0;

    // Positive biases MUST pass Elo soundness gate (never boost blunders at 2000!);
    // negative penalties (avoiding bad trades / risky shield breaks / hanging pieces) apply cleanly!
    const u = clamp((elo - 400) / 2000, 0, 1);
    const expressiveness = 0.88 + 0.14 * Math.sin(Math.PI * clamp(u, 0, 1)); // gentle amplitude across 400..2400
    if (rawLogit > 0) {
      const gate = computeSoundnessGate(cand.estCpLoss, elo, style.id);
      return rawLogit * gate * expressiveness;
    }
    return rawLogit * expressiveness;
  }

  exp.styles = {
    STYLE_DEFS,
    getStyleProfile,
    computeSoundnessGate,
    computeRawStyleLogit,
    computeStyleAdjustment,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exp.styles;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
