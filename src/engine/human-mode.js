// =============================================================================
// src/engine/human-mode.js — Phase 3 Continuous Elo Human Mode Facade
// =============================================================================
// Exposed on window.__chessio.human.
// Integrates the empirically calibrated M4.1 Phase 2.1 Continuous Elo model
// (400..2400 Lichess Elo, default 1200) and six orthogonal playing styles built
// cleanly over Stockfish MultiPV-5 + pure-JS 1-ply SEE (chess-eval-fast.js).
//
// Replaces the legacy discrete tier selector (Beginner/Intermediate/Advanced/
// Expert/Custom). Never silently reverts to tier-based logic; validates every
// move against window.__chessio.chess legal move generation and surfaces explicit
// fallback diagnostics (`fallbackActivated: true`) if safe legal fallback runs.
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });
  const exp = global.__chessioExp || (typeof window !== 'undefined' ? window.__chessioExp : null);

  const MIN_ELO = 400;
  const MAX_ELO = 2400;
  const DEFAULT_ELO = 1200;

  // Backward-compatible reference labels strictly for programmatic shims when an external
  // caller omits `elo` and explicitly passes an old `skill` token. Never exposed in UI.
  const LEGACY_SHIM_ELO = {
    beginner: 600,
    intermediate: 1000,
    advanced: 1400,
    expert: 1800,
  };

  const FALLBACK_STYLE_DEFS = {
    balanced: {
      id: 'balanced',
      label: 'Balanced',
      description: 'Natural human decision-making for the target rating without directional bias.',
    },
    aggressive: {
      id: 'aggressive',
      label: 'Aggressive',
      description: 'Prioritizes king-zone attacks, forward storm space, and keeping queens on.',
    },
    defensive: {
      id: 'defensive',
      label: 'Defensive',
      description: 'Prioritizes castling, king shelter, rescuing hanging pieces, and sound simplifications.',
    },
    positional: {
      id: 'positional',
      label: 'Positional',
      description: 'Prioritizes central control, minor development, pawn structure, and endgame king activity.',
    },
    tactical: {
      id: 'tactical',
      label: 'Tactical',
      description: 'Prioritizes double attacks, SEE-positive captures, forcing checks, and sharper tactics.',
    },
    risky: {
      id: 'risky',
      label: 'Risky',
      description: 'Favors sharp double-edged complications and dynamic imbalances within rating bounds.',
    },
  };

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function getExpNamespace() {
    return global.__chessioExp || (typeof window !== 'undefined' ? window.__chessioExp : null) || exp;
  }

  function normalizeElo(rawElo) {
    const expNs = getExpNamespace();
    if (expNs && expNs.elo && typeof expNs.elo.normalizeElo === 'function') {
      return expNs.elo.normalizeElo(rawElo);
    }
    const n = Number(rawElo);
    if (!Number.isFinite(n)) return DEFAULT_ELO;
    return clamp(Math.round(n), MIN_ELO, MAX_ELO);
  }

  function resolveEloOption(options = {}) {
    if (options.elo !== undefined && options.elo !== null && Number.isFinite(Number(options.elo))) {
      return normalizeElo(options.elo);
    }
    if (options.humanElo !== undefined && options.humanElo !== null && Number.isFinite(Number(options.humanElo))) {
      return normalizeElo(options.humanElo);
    }
    if (options.customRating !== undefined && options.customRating !== null && Number.isFinite(Number(options.customRating))) {
      return normalizeElo(options.customRating);
    }
    if (typeof options.skill === 'string') {
      const k = options.skill.toLowerCase().trim();
      if (LEGACY_SHIM_ELO[k] != null) return LEGACY_SHIM_ELO[k];
    }
    return DEFAULT_ELO;
  }

  function ensureCalibratedParams() {
    const expNs = getExpNamespace();
    if (!expNs || !expNs.elo) return { ready: false, reason: 'CONTINUOUS_ELO_MODULE_MISSING' };
    const current = expNs.elo.getModelParams();
    if (!current || current.version === 'fallback-prior') {
      if (ns.humanEloParams && typeof expNs.elo.setModelParams === 'function') {
        expNs.elo.setModelParams(ns.humanEloParams);
      }
    }
    const loaded = expNs.elo.getModelParams();
    const valid = Boolean(loaded && loaded.version && loaded.version !== 'fallback-prior' && loaded.weights);
    return {
      ready: valid,
      version: loaded ? loaded.version : null,
      reason: valid ? null : 'CALIBRATED_PARAMS_MISSING',
    };
  }

  function getStyleProfile(styleId) {
    const expNs = getExpNamespace();
    const key = String(styleId || 'balanced').toLowerCase().trim();
    const def = (expNs && expNs.styles && typeof expNs.styles.getStyleProfile === 'function')
      ? expNs.styles.getStyleProfile(key)
      : (FALLBACK_STYLE_DEFS[key] || FALLBACK_STYLE_DEFS.balanced);
    return {
      ...def,
      summary: def.description || (FALLBACK_STYLE_DEFS[def.id] && FALLBACK_STYLE_DEFS[def.id].description) || '',
    };
  }

  function getRecommendedSearchConfig(rawElo, options = {}) {
    const elo = normalizeElo(rawElo);
    const expNs = getExpNamespace();
    if (expNs && expNs.elo && typeof expNs.elo.getRecommendedSearchConfig === 'function') {
      return expNs.elo.getRecommendedSearchConfig(elo, options);
    }
    const u = (elo - MIN_ELO) / (MAX_ELO - MIN_ELO);
    return {
      profile: 'adaptive_complete_d14',
      elo,
      targetMultiPV: 5,
      depthCap: Math.round(11 + 3 * u),
      movetimeMs: 900,
      completeFirst: true,
      rescueDepth: 12,
      rescueMovetimeMs: 900,
    };
  }

  function describeEloProfile(rawElo, paramsOverride) {
    const elo = normalizeElo(rawElo);
    ensureCalibratedParams();
    const expNs = getExpNamespace();
    if (expNs && expNs.elo && typeof expNs.elo.describeEloProfile === 'function') {
      return expNs.elo.describeEloProfile(elo, paramsOverride);
    }
    let regionConfidence = 'high';
    let uncertaintyNote = 'Calibrated on Lichess standard-pool games (Rapid/Blitz/Classical).';
    if (elo < 600) {
      regionConfidence = 'sparse_boundary_low';
      uncertaintyNote = 'Lower-boundary sparse data (<600 Lichess Elo); smoothed estimate with wider CI.';
    } else if (elo >= 2300) {
      regionConfidence = 'sparse_boundary_high';
      uncertaintyNote = 'Upper-boundary Lichess region (>=2300 Elo); do not treat as FIDE Elo.';
    }
    return {
      elo,
      depthCap: Math.round(12 + 6 * ((elo - MIN_ELO) / (MAX_ELO - MIN_ELO))),
      recommendedSearch: getRecommendedSearchConfig(elo),
      regionConfidence,
      uncertaintyNote,
      calibrationSource: 'unloaded',
    };
  }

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

  function buildUiLinesFromCandidates(candidatesSorted, pickedUci, rawLinesByUci, turn) {
    const ordered = [];
    const seen = new Set();
    const pickedCand = candidatesSorted.find((c) => c.uci === pickedUci) || candidatesSorted[0];
    if (pickedCand) {
      ordered.push(pickedCand);
      seen.add(pickedCand.uci);
    }
    // Fill top alternatives cleanly (Stockfish MultiPV lines plus up to 6 total candidates)
    const remaining = candidatesSorted
      .filter((c) => !seen.has(c.uci))
      .sort((a, b) => {
        if (a.inEngine !== b.inEngine) return a.inEngine ? -1 : 1;
        if (a.inEngine && b.inEngine) return b.moverCP - a.moverCP;
        return b.probability - a.probability;
      });
    for (const c of remaining) {
      if (ordered.length >= 6 && !c.inEngine) break;
      ordered.push(c);
      seen.add(c.uci);
    }

    return ordered.map((c, idx) => {
      const raw = rawLinesByUci.get(c.uci);
      if (raw) {
        return {
          rank: idx + 1,
          score: raw.score,
          pv: raw.pv,
          depth: raw.depth,
          provenance: c.provenance,
          humanProbability: c.probability,
        };
      }
      const whiteCp = Math.round(turn === 'b' ? -c.moverCP : c.moverCP);
      const score = c.deliversMate
        ? { type: 'mate', value: turn === 'b' ? -1 : 1 }
        : { type: 'cp', value: whiteCp };
      return {
        rank: idx + 1,
        score,
        pv: Array.isArray(c.pv) && c.pv.length > 0 ? c.pv : [c.uci],
        depth: c.sfDepth || 1,
        provenance: c.provenance,
        humanProbability: c.probability,
      };
    });
  }

  /**
   * Emergency safe legal fallback ONLY when the calibrated Phase 2.1 runtime
   * cannot run or fails verification. Never poses as the calibrated model and
   * explicitly surfaces `fallbackActivated: true` + `fallbackReason` in meta.
   */
  function safeLegalFallback(fen, parsed, legalMoves, engineLines, elo, style, reason) {
    const chess = ns.chess;
    const legalSet = new Set(legalMoves.map((m) => m.uci));
    const validEngineLines = [];
    const seen = new Set();

    if (Array.isArray(engineLines)) {
      for (const l of engineLines) {
        const uci = l && Array.isArray(l.pv) && l.pv[0] ? String(l.pv[0]).trim().toLowerCase() : null;
        if (!uci || !legalSet.has(uci) || seen.has(uci)) continue;
        seen.add(uci);
        validEngineLines.push({
          rank: validEngineLines.length + 1,
          score: l.score || { type: 'cp', value: 0 },
          pv: l.pv,
          depth: l.depth || 0,
          provenance: 'safe_legal_fallback',
        });
      }
    }

    const chosenMove = validEngineLines.length > 0
      ? String(validEngineLines[0].pv[0]).trim().toLowerCase()
      : legalMoves[0].uci;

    const lines = validEngineLines.length > 0
      ? validEngineLines
      : [{ rank: 1, score: { type: 'cp', value: 0 }, pv: [chosenMove], depth: 0, provenance: 'safe_legal_fallback' }];
    const san = chess && typeof chess.moveToSAN === 'function' ? chess.moveToSAN(fen, chosenMove) : chosenMove;

    if (typeof console !== 'undefined' && console.warn) {
      console.warn(`[Chessio Human Mode] Safe legal fallback activated (${reason}) — selected verified legal move ${chosenMove}`);
    }

    return {
      selectedMove: chosenMove,
      san,
      pv: lines[0].pv,
      provenance: 'safe_legal_fallback',
      selectedLine: lines[0],
      lines,
      meta: {
        mode: 'human',
        engineSource: 'human',
        engineLabel: 'Human Mode',
        underlyingEngineSource: validEngineLines.length > 0 ? 'stockfish' : 'legal_fallback',
        modelVersion: 'safe-legal-fallback',
        calibratedModelActive: false,
        fallbackActivated: true,
        fallbackReason: reason,
        elo,
        rating: elo,
        skillLabel: `~${elo}`,
        style: style.id,
        styleLabel: style.label,
        cpLoss: 0,
        estCpLoss: 0,
        probability: null,
        inEngine: validEngineLines.length > 0,
        engineLineCount: validEngineLines.length,
        fullTop5Returned: false,
        recommendedSearch: getRecommendedSearchConfig(elo),
      },
    };
  }

  function scorePosition(fen, engineLines, options = {}) {
    const chess = ns.chess;
    const parsed = chess ? chess.parseFEN(fen) : null;
    if (!parsed) return null;
    const paramCheck = ensureCalibratedParams();
    const expNs = getExpNamespace();
    if (!paramCheck.ready || !expNs || !expNs.humanV2) return null;

    const elo = resolveEloOption(options);
    const style = getStyleProfile(options.style);
    const res = expNs.humanV2.scorePosition(fen, engineLines, {
      blunderGuard: options.blunderGuard,
      elo,
      style: style.id,
      clockSec: options.clockSec,
      maxCandidates: options.maxCandidates,
      checkAllowsMateIn1: options.checkAllowsMateIn1,
    });
    if (!res) return null;
    return {
      ...res,
      calibratedModelActive: true,
      fallbackActivated: false,
      modelVersion: paramCheck.version,
    };
  }

  // Reuse style features without sampling human moves or changing Stockfish strength.
  function selectEngineStyleLine(fen, lines, style) {
    const first = lines?.[0];
    if (!style || style === 'balanced' || lines?.length < 2 ||
        first?.score?.type !== 'cp' || !Number.isFinite(first.score.value)) return first;
    const scored = scorePosition(fen, lines, { elo: MAX_ELO, style });
    if (!scored) return first;
    const features = new Map(scored.candidates.map(c => [c.uci, c]));
    const turn = fen.split(' ')[1];
    const top = scoreToMoverCP(first.score, turn);
    const limit = style === 'risky' ? 40 : 25;
    let selected = first;
    let best = 40 * (features.get(first.pv[0])?.styleLogit || 0);
    for (const line of lines.slice(1)) {
      if (line.depth !== first.depth || line.score?.type !== 'cp' || !Number.isFinite(line.score.value)) continue;
      const candidate = features.get(line.pv?.[0]);
      const loss = top - scoreToMoverCP(line.score, turn);
      if (!candidate?.inEngine || candidate.allowsMateIn1 || loss > limit) continue;
      const value = 40 * candidate.styleLogit - loss;
      if (value > best) {
        selected = line;
        best = value;
      }
    }
    return selected;
  }

  function selectHumanMove(fen, engineLines, options = {}) {
    const chess = ns.chess;
    const parsed = chess ? chess.parseFEN(fen) : null;
    if (!parsed) return null;

    const legalMoves = chess.generateLegalMoves(parsed);
    if (!legalMoves || legalMoves.length === 0) return null;
    const legalSet = new Set(legalMoves.map((m) => m.uci));

    const elo = resolveEloOption(options);
    const style = getStyleProfile(options.style);

    const paramCheck = ensureCalibratedParams();
    const expNs = getExpNamespace();
    if (!paramCheck.ready || !expNs || !expNs.humanV2) {
      return safeLegalFallback(
        fen,
        parsed,
        legalMoves,
        engineLines,
        elo,
        style,
        paramCheck.reason || 'HUMAN_V2_RUNTIME_UNAVAILABLE'
      );
    }

    let res = null;
    try {
      res = expNs.humanV2.selectHumanMoveV2(fen, engineLines, {
        blunderGuard: options.blunderGuard,
        elo,
        style: style.id,
        clockSec: options.clockSec,
        rng: options.rng,
        seed: options.seed,
        maxCandidates: options.maxCandidates,
        checkAllowsMateIn1: options.checkAllowsMateIn1,
      });
    } catch (err) {
      return safeLegalFallback(
        fen,
        parsed,
        legalMoves,
        engineLines,
        elo,
        style,
        `SELECTOR_EXCEPTION:${(err && err.message) || 'unknown'}`
      );
    }

    if (!res || !res.selectedMove || !legalSet.has(res.selectedMove)) {
      return safeLegalFallback(
        fen,
        parsed,
        legalMoves,
        engineLines,
        elo,
        style,
        res && res.selectedMove ? `ILLEGAL_OR_INVALID_MOVE:${res.selectedMove}` : 'EMPTY_SELECTION'
      );
    }

    // Index raw normalized Stockfish lines to retain exact White-positive Stockfish evals for display
    const rawByUci = new Map();
    if (Array.isArray(engineLines)) {
      for (const l of engineLines) {
        const uci = l && Array.isArray(l.pv) && l.pv[0] ? String(l.pv[0]).trim().toLowerCase() : null;
        if (!uci || !legalSet.has(uci)) continue;
        // Prefer matching exact selectedEngineDepth when multi-depth arrays were passed
        const selDepth = res.meta && res.meta.selectedEngineDepth;
        if (!rawByUci.has(uci) || (selDepth && Number(l.depth) === selDepth)) {
          rawByUci.set(uci, l);
        }
      }
    }

    const uiLines = buildUiLinesFromCandidates(res.candidates, res.selectedMove, rawByUci, parsed.turn);
    const san = res.san || (typeof chess.moveToSAN === 'function' ? chess.moveToSAN(fen, res.selectedMove) : res.selectedMove);

    return {
      selectedMove: res.selectedMove,
      san,
      pv: uiLines[0] ? uiLines[0].pv : [res.selectedMove],
      provenance: res.provenance,
      probability: res.probability,
      selectedLine: uiLines[0],
      lines: uiLines,
      candidates: res.candidates,
      posCtx: res.posCtx,
      meta: {
        mode: 'human',
        engineSource: 'human',
        engineLabel: 'Human Mode',
        underlyingEngineSource: (res.meta && res.meta.engineLineCount > 0) ? 'stockfish' : 'js_1ply',
        modelVersion: paramCheck.version || 'phase2-cont-elo-v1',
        calibratedModelActive: true,
        fallbackActivated: false,
        fallbackReason: null,
        elo: res.elo,
        rating: res.elo,
        skillLabel: `Lichess ~${res.elo}`,
        style: style.id,
        styleLabel: style.label,
        cpLoss: Math.round(res.estCpLoss || 0),
        blunderGuard: res.meta.blunderGuard,
        estCpLoss: Math.round(res.estCpLoss || 0),
        probability: res.probability,
        modelRank: res.meta ? res.meta.modelRank : null,
        sfRank: res.meta ? res.meta.sfRank : null,
        inEngine: res.meta ? res.meta.inEngine : false,
        provenance: res.provenance,
        engineLineCount: res.meta ? res.meta.engineLineCount : 0,
        fullTop5Returned: res.meta ? res.meta.fullTop5Returned : false,
        engineCompleteness: res.meta ? res.meta.engineCompleteness : 0,
        selectedEngineDepth: res.meta ? res.meta.selectedEngineDepth : 0,
        recommendedSearch: res.meta ? res.meta.recommendedSearch : getRecommendedSearchConfig(res.elo),
        regionConfidence: res.meta ? res.meta.regionConfidence : 'high',
        slipRate: res.meta ? res.meta.slipRate : 0,
        effTemp: res.meta ? res.meta.effTemp : 1,
      },
    };
  }

  ns.human = {
    MIN_ELO,
    MAX_ELO,
    DEFAULT_ELO,
    STYLE_PROFILES: FALLBACK_STYLE_DEFS,
    normalizeElo,
    describeEloProfile,
    getRecommendedSearchConfig,
    getStyleProfile,
    scoreToMoverCP,
    scorePosition,
    selectEngineStyleLine,
    selectHumanMove,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = ns.human;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
