// =============================================================================
// src/engine/human-mode.js — Human Decision-Making & Playing Style Layer
// =============================================================================
// Separate move-selection layer built on top of Stockfish evaluations and the
// Chess Rules Core (window.__chessio.chess). Does NOT modify Stockfish's search
// algorithm and never relies solely on Stockfish Skill Level.
//
// Models:
//   - Skill-calibrated softmax temperature & acceptable centipawn loss
//   - Tactical oversight probability (missing sharp one-move tactics at low Elo)
//   - Blunder probability (including suboptimal legal moves at lower skill)
//   - Six distinct playing styles computed from real board geometry
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  const PIECE_VALUES = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };

  const SKILL_PROFILES = {
    beginner: {
      id: 'beginner',
      label: 'Beginner',
      rating: 600,
      rangeLabel: '400–800',
      temperature: 145,
      maxAcceptableLoss: 380,
      blunderChance: 0.22,
      tacticalBlindness: 0.45,
      depthCap: 10,
      summary: 'Frequent tactical oversights and loose positional play.',
    },
    intermediate: {
      id: 'intermediate',
      label: 'Intermediate',
      rating: 1000,
      rangeLabel: '800–1200',
      temperature: 85,
      maxAcceptableLoss: 220,
      blunderChance: 0.11,
      tacticalBlindness: 0.25,
      depthCap: 12,
      summary: 'Solid fundamentals with occasional tactical slips.',
    },
    advanced: {
      id: 'advanced',
      label: 'Advanced',
      rating: 1400,
      rangeLabel: '1200–1600',
      temperature: 45,
      maxAcceptableLoss: 115,
      blunderChance: 0.045,
      tacticalBlindness: 0.10,
      depthCap: 14,
      summary: 'Consistent calculation with infrequent inaccuracies.',
    },
    expert: {
      id: 'expert',
      label: 'Expert',
      rating: 1800,
      rangeLabel: '1600–2000',
      temperature: 20,
      maxAcceptableLoss: 55,
      blunderChance: 0.015,
      tacticalBlindness: 0.03,
      depthCap: 16,
      summary: 'Strong, disciplined choices that still reflect human tendencies.',
    },
  };

  const STYLE_PROFILES = {
    balanced: {
      id: 'balanced',
      label: 'Balanced',
      summary: 'General-purpose human decision-making.',
      tempMult: 1.0,
      lossMult: 1.0,
      blindnessMult: 1.0,
    },
    aggressive: {
      id: 'aggressive',
      label: 'Aggressive',
      summary: 'Prefers attacking chances, checks, and complications.',
      tempMult: 1.1,
      lossMult: 1.15,
      blindnessMult: 1.0,
    },
    defensive: {
      id: 'defensive',
      label: 'Defensive',
      summary: 'Prioritizes king safety, castling, and reducing risk.',
      tempMult: 0.9,
      lossMult: 0.85,
      blindnessMult: 1.0,
    },
    positional: {
      id: 'positional',
      label: 'Positional',
      summary: 'Values pawn structure, center control, and piece activity.',
      tempMult: 0.92,
      lossMult: 0.9,
      blindnessMult: 1.05,
    },
    tactical: {
      id: 'tactical',
      label: 'Tactical',
      summary: 'Seeks forks, pins, double attacks, and forcing lines.',
      tempMult: 1.05,
      lossMult: 1.05,
      blindnessMult: 0.72,
    },
    risky: {
      id: 'risky',
      label: 'Risky',
      summary: 'Willing to enter sharp, double-edged, or speculative lines.',
      tempMult: 1.45,
      lossMult: 1.4,
      blindnessMult: 1.15,
    },
  };

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  /**
   * Build continuous skill parameters for any rating (400..2400).
   */
  function getSkillProfile(skillId, customRating = 1200) {
    if (skillId !== 'custom' && SKILL_PROFILES[skillId]) {
      return { ...SKILL_PROFILES[skillId] };
    }

    const r = Math.max(400, Math.min(2400, Number(customRating) || 1200));
    const anchors = [
      { rating: 400,  temp: 175, loss: 460, blunder: 0.28, blind: 0.55, depth: 9 },
      { rating: 800,  temp: 110, loss: 280, blunder: 0.15, blind: 0.32, depth: 11 },
      { rating: 1200, temp: 62,  loss: 160, blunder: 0.07, blind: 0.16, depth: 13 },
      { rating: 1600, temp: 30,  loss: 80,  blunder: 0.025, blind: 0.06, depth: 15 },
      { rating: 2000, temp: 14,  loss: 40,  blunder: 0.008, blind: 0.02, depth: 17 },
      { rating: 2400, temp: 7,   loss: 22,  blunder: 0.002, blind: 0.005, depth: 18 },
    ];

    let lo = anchors[0];
    let hi = anchors[anchors.length - 1];
    for (let i = 0; i < anchors.length - 1; i++) {
      if (r >= anchors[i].rating && r <= anchors[i + 1].rating) {
        lo = anchors[i];
        hi = anchors[i + 1];
        break;
      }
    }
    const span = Math.max(1, hi.rating - lo.rating);
    const t = (r - lo.rating) / span;

    return {
      id: 'custom',
      label: 'Custom',
      rating: Math.round(r),
      rangeLabel: `~${Math.round(r)}`,
      temperature: Math.round(lerp(lo.temp, hi.temp, t)),
      maxAcceptableLoss: Math.round(lerp(lo.loss, hi.loss, t)),
      blunderChance: Number(lerp(lo.blunder, hi.blunder, t).toFixed(3)),
      tacticalBlindness: Number(lerp(lo.blind, hi.blind, t).toFixed(3)),
      depthCap: Math.round(lerp(lo.depth, hi.depth, t)),
      summary: `Custom target ~${Math.round(r)} (approximate strength simulation).`,
    };
  }

  function getStyleProfile(styleId) {
    return STYLE_PROFILES[styleId] || STYLE_PROFILES.balanced;
  }

  /**
   * Convert a White-positive score ({ type: 'cp'|'mate', value }) to centipawns
   * from the perspective of the side to move ('w' | 'b').
   */
  function scoreToMoverCP(whiteScore, turn) {
    if (!whiteScore || typeof whiteScore.value !== 'number') return 0;
    const sign = turn === 'b' ? -1 : 1;
    const raw = whiteScore.value * sign;
    if (whiteScore.type === 'mate') {
      if (raw > 0) return 10000 - Math.min(99, raw) * 20;
      if (raw < 0) return -10000 - Math.max(-99, raw) * 20;
      return 0;
    }
    return raw;
  }

  /**
   * Evaluate chess-specific tactical and positional features of a legal move
   * using window.__chessio.chess board geometry.
   */
  function extractMoveFeatures(fen, uciMove) {
    const chess = ns.chess;
    const fallback = {
      isCheck: false,
      isCapture: false,
      isQueenTrade: false,
      isCastling: false,
      isCenterMove: false,
      isDevelopment: false,
      attacksEnemyKingZone: false,
      doubleAttackCount: 0,
      createsDoubledPawn: false,
      kingPawnShieldBroken: false,
      sacrificeMargin: 0,
    };
    if (!chess) return fallback;

    const before = chess.parseFEN(fen);
    if (!before) return fallback;

    const legal = chess.generateLegalMoves(before);
    const move = legal.find((m) => m.uci === String(uciMove).toLowerCase());
    if (!move) return fallback;

    const made = chess.makeMove(before, move.uci);
    if (!made) return fallback;
    const after = made.state;
    const moverColor = before.turn;
    const enemyColor = moverColor === 'w' ? 'b' : 'w';

    const isCheck = chess.isInCheck(after.board, enemyColor);
    const isCapture = !!move.captured;
    const capturedPiece = move.captured ? move.captured.toLowerCase() : null;
    const moverType = move.piece.toLowerCase();
    const isQueenTrade = moverType === 'q' && capturedPiece === 'q';
    const isCastling = !!move.isCastle;

    // Central squares: d4(4,3), e4(4,4), d5(3,3), e5(3,4), c4(4,2), c5(3,2), f4(4,5), f5(3,5)
    const isCenterMove = move.tr >= 3 && move.tr <= 4 && move.tc >= 2 && move.tc <= 5;
    const backRow = moverColor === 'w' ? 7 : 0;
    const isDevelopment = (moverType === 'n' || moverType === 'b') && move.fr === backRow && move.tr !== backRow;

    // Enemy king zone proximity
    let enemyKingPos = null;
    let ownKingPos = null;
    const ownKingChar = moverColor === 'w' ? 'K' : 'k';
    const enemyKingChar = moverColor === 'w' ? 'k' : 'K';
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (after.board[r][c] === enemyKingChar) enemyKingPos = [r, c];
        if (after.board[r][c] === ownKingChar) ownKingPos = [r, c];
      }
    }

    const attacksEnemyKingZone = !!(
      enemyKingPos &&
      Math.abs(move.tr - enemyKingPos[0]) <= 2 &&
      Math.abs(move.tc - enemyKingPos[1]) <= 2
    );

    // Count enemy pieces attacked by the moved piece on its new square (fork / double attack heuristic)
    let doubleAttackCount = 0;
    if (moverType !== 'k') {
      const pieceMovesAfter = chess.generateLegalMoves({ ...after, turn: moverColor });
      const attackedTargets = new Set();
      for (const pm of pieceMovesAfter) {
        if (pm.fr === move.tr && pm.fc === move.tc && pm.captured) {
          const val = PIECE_VALUES[pm.captured.toLowerCase()] || 0;
          if (val >= 300 || !chess.isSquareAttacked(after.board, pm.tr, pm.tc, enemyColor)) {
            attackedTargets.add(pm.to);
          }
        }
      }
      doubleAttackCount = attackedTargets.size;
    }

    // Doubled pawn check
    let createsDoubledPawn = false;
    if (moverType === 'p') {
      const ownPawn = moverColor === 'w' ? 'P' : 'p';
      let pawnsOnFile = 0;
      for (let r = 0; r < 8; r++) {
        if (after.board[r][move.tc] === ownPawn) pawnsOnFile++;
      }
      createsDoubledPawn = pawnsOnFile >= 2;
    }

    // Moving pawns in front of a castled king
    let kingPawnShieldBroken = false;
    if (moverType === 'p' && ownKingPos && (ownKingPos[1] >= 6 || ownKingPos[1] <= 2)) {
      if (Math.abs(move.fc - ownKingPos[1]) <= 1 && Math.abs(move.fr - ownKingPos[0]) <= 2) {
        kingPawnShieldBroken = true;
      }
    }

    // Sacrifice margin: mover lands on square attacked by enemy and worth more than captured piece
    let sacrificeMargin = 0;
    const isAttackedAfter = chess.isSquareAttacked(after.board, move.tr, move.tc, enemyColor);
    if (isAttackedAfter) {
      const lost = PIECE_VALUES[moverType] || 0;
      const gained = capturedPiece ? (PIECE_VALUES[capturedPiece] || 0) : 0;
      if (lost > gained + 50) sacrificeMargin = lost - gained;
    }

    return {
      isCheck,
      isCapture,
      isQueenTrade,
      isCastling,
      isCenterMove,
      isDevelopment,
      attacksEnemyKingZone,
      doubleAttackCount,
      createsDoubledPawn,
      kingPawnShieldBroken,
      sacrificeMargin,
    };
  }

  /**
   * Compute a centipawn-equivalent style preference bonus for a move.
   */
  function computeStyleBonus(features, styleId, skillRating) {
    // Scale style bias gently at high ratings so Expert stays strong and realistic
    const strengthScale = skillRating >= 1700 ? 0.72 : skillRating >= 1300 ? 0.88 : 1.0;
    let bonus = 0;

    switch (styleId) {
      case 'aggressive':
        if (features.isCheck) bonus += 34;
        if (features.attacksEnemyKingZone) bonus += 30;
        if (features.isCapture && !features.isQueenTrade) bonus += 16;
        if (features.isQueenTrade) bonus -= 28;
        if (features.sacrificeMargin > 0) bonus += 14;
        break;

      case 'defensive':
        if (features.isCastling) bonus += 44;
        if (features.isQueenTrade) bonus += 30;
        if (features.kingPawnShieldBroken) bonus -= 38;
        if (features.sacrificeMargin > 0) bonus -= 35;
        if (features.attacksEnemyKingZone && !features.isCheck) bonus -= 8;
        break;

      case 'positional':
        if (features.isCenterMove) bonus += 26;
        if (features.isDevelopment) bonus += 24;
        if (features.isCastling) bonus += 22;
        if (features.createsDoubledPawn) bonus -= 32;
        if (features.sacrificeMargin > 120) bonus -= 20;
        break;

      case 'tactical':
        if (features.doubleAttackCount >= 2) bonus += 46;
        if (features.isCheck) bonus += 32;
        if (features.isCapture) bonus += 20;
        if (features.attacksEnemyKingZone) bonus += 18;
        break;

      case 'risky':
        if (features.sacrificeMargin > 0) bonus += 38;
        if (features.isCheck) bonus += 22;
        if (features.attacksEnemyKingZone) bonus += 26;
        if (features.isQueenTrade) bonus -= 34;
        if (features.isCastling) bonus -= 10;
        break;

      case 'balanced':
      default:
        if (features.isCastling) bonus += 8;
        if (features.isDevelopment) bonus += 6;
        break;
    }

    return Math.round(bonus * strengthScale);
  }

  /**
   * Sample index from normalized softmax distribution over scores.
   */
  function sampleSoftmax(items, temperature, rng = Math.random) {
    if (items.length === 1) return items[0];
    const T = Math.max(5, temperature);
    let maxS = -Infinity;
    for (const it of items) {
      if (it.adjustedScore > maxS) maxS = it.adjustedScore;
    }

    const weights = items.map((it) => Math.exp(Math.max(-20, (it.adjustedScore - maxS) / T)));
    const sum = weights.reduce((a, b) => a + b, 0);
    if (!Number.isFinite(sum) || sum <= 0) return items[0];

    let r = rng() * sum;
    for (let i = 0; i < items.length; i++) {
      r -= weights[i];
      if (r <= 0) return items[i];
    }
    return items[items.length - 1];
  }

  /**
   * Select a human-like legal move given Stockfish MultiPV lines and options.
   *
   * @param {string} fen
   * @param {Array} engineLines - Stockfish lines with White-positive scores
   * @param {Object} options - { skill, customRating, style, rng }
   */
  function selectHumanMove(fen, engineLines, options = {}) {
    const chess = ns.chess;
    const parsed = chess ? chess.parseFEN(fen) : null;
    if (!parsed) return null;

    const rng = typeof options.rng === 'function' ? options.rng : Math.random;
    const skill = getSkillProfile(options.skill || 'intermediate', options.customRating);
    const style = getStyleProfile(options.style || 'balanced');

    const legalMoves = chess.generateLegalMoves(parsed);
    if (legalMoves.length === 0) return null;

    // 1) Deduplicate & validate engine candidate moves against legal moves
    const candidateMap = new Map();
    if (Array.isArray(engineLines)) {
      for (const line of engineLines) {
        if (!line || !Array.isArray(line.pv) || line.pv.length === 0) continue;
        const uci = String(line.pv[0]).trim().toLowerCase();
        if (!legalMoves.some((m) => m.uci === uci)) continue;
        if (!candidateMap.has(uci)) {
          candidateMap.set(uci, {
            uci,
            line,
            moverCP: scoreToMoverCP(line.score, parsed.turn),
            depth: line.depth || 0,
            score: line.score || { type: 'cp', value: 0 },
          });
        }
      }
    }

    // Fallback when engine lines are missing or incomplete: build from legal moves
    if (candidateMap.size === 0) {
      for (const lm of legalMoves.slice(0, 6)) {
        candidateMap.set(lm.uci, {
          uci: lm.uci,
          line: { rank: candidateMap.size + 1, score: { type: 'cp', value: 0 }, pv: [lm.uci], depth: 0 },
          moverCP: 0,
          depth: 0,
          score: { type: 'cp', value: 0 },
        });
      }
    }

    const candidates = Array.from(candidateMap.values()).sort((a, b) => b.moverCP - a.moverCP);
    const bestCP = candidates[0].moverCP;

    // 2) Enrich candidates with board features & style bias
    for (const cand of candidates) {
      cand.features = extractMoveFeatures(fen, cand.uci);
      cand.styleBonus = computeStyleBonus(cand.features, style.id, skill.rating);
      cand.cpLoss = Math.max(0, bestCP - cand.moverCP);
      cand.adjustedScore = cand.moverCP + cand.styleBonus;
    }

    // 3) Check tactical oversight: if #1 move is a sharp tactical win (big gap over #2)
    let pool = candidates;
    let tacticalOversight = false;
    if (candidates.length >= 2) {
      const gap = candidates[0].moverCP - candidates[1].moverCP;
      const isSharpTactic = gap >= 140 && (candidates[0].features.isCapture || candidates[0].features.isCheck || candidates[0].features.doubleAttackCount >= 2);
      const oversightChance = Math.min(0.75, skill.tacticalBlindness * style.blindnessMult);
      if (isSharpTactic && rng() < oversightChance) {
        pool = candidates.slice(1);
        tacticalOversight = true;
      }
    }

    // 4) Blunder probability vs acceptable CP-loss pool
    const maxLoss = Math.round(skill.maxAcceptableLoss * style.lossMult);
    const blunderRoll = rng() < skill.blunderChance;
    let filteredPool;
    if (blunderRoll && pool.length > 1) {
      // Simulate realistic inaccuracy/blunder: allow weaker Stockfish lines or legal non-trivial moves
      const weaker = pool.filter((c) => c.cpLoss > 35 && c.cpLoss <= maxLoss * 2.2);
      filteredPool = weaker.length > 0 ? weaker : pool;
    } else {
      const acceptable = pool.filter((c) => c.cpLoss <= maxLoss);
      filteredPool = acceptable.length > 0 ? acceptable : [pool[0]];
    }

    const temp = Math.max(5, skill.temperature * style.tempMult);
    const chosen = sampleSoftmax(filteredPool, temp, rng);

    // Build re-ranked lines with chosen human move promoted to rank 1 (keeping true White-positive evals!)
    const reorderedLines = [chosen.line];
    for (const c of candidates) {
      if (c.uci !== chosen.uci) reorderedLines.push(c.line);
    }
    const rankedLines = reorderedLines.map((l, idx) => ({ ...l, rank: idx + 1 }));

    return {
      selectedMove: chosen.uci,
      selectedLine: rankedLines[0],
      lines: rankedLines,
      meta: {
        mode: 'human',
        skill: skill.id,
        skillLabel: skill.label,
        rating: skill.rating,
        style: style.id,
        styleLabel: style.label,
        cpLoss: chosen.cpLoss,
        wasBlunder: chosen.cpLoss >= 150,
        tacticalOversight,
        candidateCount: candidates.length,
      },
    };
  }

  ns.human = {
    SKILL_PROFILES,
    STYLE_PROFILES,
    getSkillProfile,
    getStyleProfile,
    extractMoveFeatures,
    computeStyleBonus,
    selectHumanMove,
  };
})(typeof window !== 'undefined' ? window : globalThis);
