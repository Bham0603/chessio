// =============================================================================
// src/engine/ai-coach.js — Chessio 2.0 AI Explanations & Learning Assistant
// =============================================================================
// Exposed on window.__chessio.coach.
// Two-layer architecture:
//   Layer 1 (Local Explanation Engine): Deterministic, offline, grounded solely
//     in verified FEN positions, Stockfish evaluations/MultiPVs, Chess Rules
//     Core, Threat Detection, Suggestion Mode, and Advanced Analysis metrics.
//   Layer 2 (Optional LLM Provider Abstraction): Privacy-preserving backend/proxy
//     adapter requiring explicit consent and containing zero embedded API keys.
//     Falls back cleanly to Layer 1 when offline, disabled, or unconfigured.
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  const VALID_LEVELS = ['beginner', 'intermediate', 'advanced'];
  const VALID_DETAIL = ['concise', 'detailed'];
  const VALID_SOURCES = ['stockfish', 'chessio-neural', 'chessio-neural-v1', 'chessio-neural-v2c', 'human', 'unknown'];
  const SOURCE_LABELS = Object.freeze({
    stockfish: 'Stockfish',
    'chessio-neural': 'Chessio Neural',
    'chessio-neural-v1': 'Chessio Neural V1',
    'chessio-neural-v2c': 'Chessio Neural V2-C',
    human: 'Human Mode',
    unknown: 'Unknown',
  });

  function isNeuralSource(src) {
    return src === 'chessio-neural' || src === 'chessio-neural-v1' || src === 'chessio-neural-v2c';
  }
  const FILES = 'abcdefgh';
  const PIECE_NAMES = {
    p: 'pawn',
    n: 'knight',
    b: 'bishop',
    r: 'rook',
    q: 'queen',
    k: 'king',
  };
  const PIECE_VALUES = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 20000 };

  function capFirst(str) {
    return str ? str.charAt(0).toUpperCase() + str.slice(1) : '';
  }

  function normLevel(level) {
    return VALID_LEVELS.includes(level) ? level : 'intermediate';
  }

  function normDetail(detail) {
    return VALID_DETAIL.includes(detail) ? detail : 'concise';
  }

  function sideWord(turnOrColor) {
    return turnOrColor === 'b' || turnOrColor === 'black' ? 'Black' : 'White';
  }

  function sideKey(turnOrColor) {
    return turnOrColor === 'b' || turnOrColor === 'black' ? 'black' : 'white';
  }

  function formatEvalText(score) {
    if (ns.analysis && typeof ns.analysis.formatEvalText === 'function') {
      return ns.analysis.formatEvalText(score);
    }
    if (!score || typeof score.value !== 'number') return '—';
    if (score.type === 'mate') {
      if (score.value === 0) return score.winner === 'black' ? '-M0' : '+M0';
      return `${score.value >= 0 ? '+' : '-'}M${Math.abs(score.value)}`;
    }
    const p = score.value / 100;
    return `${p >= 0 ? '+' : ''}${p.toFixed(1)}`;
  }

  function toMoverCP(score, turnChar) {
    if (ns.analysis && typeof ns.analysis.scoreToMoverCP === 'function') {
      return ns.analysis.scoreToMoverCP(score, turnChar);
    }
    if (!score || typeof score.value !== 'number') return 0;
    const sign = turnChar === 'b' ? -1 : 1;
    return (score.type === 'mate' ? (score.value >= 0 ? 10000 : -10000) : score.value) * sign;
  }

  // ---------------------------------------------------------------------------
  // Bounded Deterministic LRU Explanation Cache
  // ---------------------------------------------------------------------------

  function createExplanationCache(maxEntries = 96) {
    const map = new Map();

    function buildKey(parts = {}) {
      if (Array.isArray(parts)) return parts.join('::');
      const fenParts = String(parts.fen || '').trim().split(/\s+/);
      const fenCore = `${fenParts[0] || ''}|${fenParts[1] || 'w'}|${fenParts[2] || '-'}|${fenParts[3] || '-'}`;
      const src = VALID_SOURCES.includes(parts.engineSource) ? parts.engineSource : 'unknown';
      const mHash = parts.modelHash ? String(parts.modelHash).toLowerCase() : '-';
      return [
        parts.kind || 'pos',
        src,
        mHash,
        fenCore,
        parts.playedUci || '-',
        parts.evalSig || '-',
        normLevel(parts.level),
        normDetail(parts.detail),
        parts.pairKey || '-',
        parts.playerColor || 'auto',
      ].join('::');
    }

    function get(keyParts) {
      const key = typeof keyParts === 'string' ? keyParts : buildKey(keyParts);
      if (!map.has(key)) return null;
      const val = map.get(key);
      map.delete(key);
      map.set(key, val);
      return val;
    }

    function set(keyParts, value) {
      const key = typeof keyParts === 'string' ? keyParts : buildKey(keyParts);
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
      return value;
    }

    function clear() {
      map.clear();
    }

    return {
      buildKey,
      get,
      set,
      clear,
      size: () => map.size,
    };
  }

  // ---------------------------------------------------------------------------
  // Verified Positional Structure & Safety Feature Extractor
  // ---------------------------------------------------------------------------

  function findKingCoords(board, colorChar) {
    const target = colorChar === 'w' ? 'K' : 'k';
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (board[r][c] === target) return [r, c];
      }
    }
    return null;
  }

  function extractDetailedPositionalFeatures(fen, historyMoves = []) {
    const chess = ns.chess;
    if (!chess || !fen || typeof fen !== 'string') return null;
    const state = chess.parseFEN(fen);
    if (!state) return null;

    const board = state.board;
    const baseIns = ns.analysis ? ns.analysis.analyzePositionalInsights(fen, historyMoves) : null;
    const pawnsByFile = { w: Array(8).fill(0), b: Array(8).fill(0) };

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const ch = board[r][c];
        if (ch === 'P') pawnsByFile.w[c]++;
        else if (ch === 'p') pawnsByFile.b[c]++;
      }
    }

    const openFiles = [];
    const semiOpenW = [];
    const semiOpenB = [];
    for (let c = 0; c < 8; c++) {
      if (pawnsByFile.w[c] === 0 && pawnsByFile.b[c] === 0) openFiles.push(FILES[c]);
      else if (pawnsByFile.w[c] === 0 && pawnsByFile.b[c] > 0) semiOpenW.push(FILES[c]);
      else if (pawnsByFile.b[c] === 0 && pawnsByFile.w[c] > 0) semiOpenB.push(FILES[c]);
    }

    // Center control index & space in opponent half
    let centerWhite = 0;
    let centerBlack = 0;
    for (const [r, c] of [[3, 3], [3, 4], [4, 3], [4, 4]]) {
      const p = board[r][c];
      if (p && p === p.toUpperCase()) centerWhite += 2;
      else if (p && p === p.toLowerCase()) centerBlack += 2;
      if (chess.isSquareAttacked(board, r, c, 'w')) centerWhite++;
      if (chess.isSquareAttacked(board, r, c, 'b')) centerBlack++;
    }

    let spaceWhite = 0;
    let spaceBlack = 0;
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (r <= 3 && chess.isSquareAttacked(board, r, c, 'w')) spaceWhite++;
        if (r >= 4 && chess.isSquareAttacked(board, r, c, 'b')) spaceBlack++;
      }
    }

    // Outposts (ranks 4-6 for White, 3-5 for Black supported by own pawn and safe from adjacent enemy pawns)
    const outposts = { white: [], black: [] };
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const ch = board[r][c];
        if (ch === 'N' || ch === 'B') {
          if (r >= 2 && r <= 4) {
            const guardedByPawn = (r + 1 < 8) && ((c > 0 && board[r + 1][c - 1] === 'P') || (c < 7 && board[r + 1][c + 1] === 'P'));
            let attackedByEnemyPawn = false;
            for (let rr = r - 1; rr >= 1; rr--) {
              if ((c > 0 && board[rr][c - 1] === 'p') || (c < 7 && board[rr][c + 1] === 'p')) {
                attackedByEnemyPawn = true;
                break;
              }
            }
            if (guardedByPawn && !attackedByEnemyPawn) {
              outposts.white.push(`${PIECE_NAMES[ch.toLowerCase()]} on ${chess.coordsToSq(r, c)}`);
            }
          }
        } else if (ch === 'n' || ch === 'b') {
          if (r >= 3 && r <= 5) {
            const guardedByPawn = (r - 1 >= 0) && ((c > 0 && board[r - 1][c - 1] === 'p') || (c < 7 && board[r - 1][c + 1] === 'p'));
            let attackedByEnemyPawn = false;
            for (let rr = r + 1; rr <= 6; rr++) {
              if ((c > 0 && board[rr][c - 1] === 'P') || (c < 7 && board[rr][c + 1] === 'P')) {
                attackedByEnemyPawn = true;
                break;
              }
            }
            if (guardedByPawn && !attackedByEnemyPawn) {
              outposts.black.push(`${PIECE_NAMES[ch.toLowerCase()]} on ${chess.coordsToSq(r, c)}`);
            }
          }
        }
      }
    }

    // Back-rank vulnerability & king pawn shelter assessment
    const checkBackRankWeak = (kingColor) => {
      const kPos = findKingCoords(board, kingColor);
      if (!kPos) return false;
      const homeRow = kingColor === 'w' ? 7 : 0;
      const shieldRow = kingColor === 'w' ? 6 : 1;
      if (kPos[0] !== homeRow) return false;
      let blockedEscapes = 0;
      for (const dc of [-1, 0, 1]) {
        const nc = kPos[1] + dc;
        if (nc < 0 || nc > 7) {
          blockedEscapes++;
          continue;
        }
        const blocker = board[shieldRow][nc];
        const enemyAttack = chess.isSquareAttacked(board, shieldRow, nc, kingColor === 'w' ? 'b' : 'w');
        if ((blocker && chess.isColor(blocker, kingColor)) || enemyAttack) {
          blockedEscapes++;
        }
      }
      if (blockedEscapes < 3) return false;
      // Only flag as an active back-rank vulnerability when enemy still owns major pieces (rook or queen)
      const enemyR = kingColor === 'w' ? 'r' : 'R';
      const enemyQ = kingColor === 'w' ? 'q' : 'Q';
      for (let rr = 0; rr < 8; rr++) {
        for (let cc = 0; cc < 8; cc++) {
          if (board[rr][cc] === enemyR || board[rr][cc] === enemyQ) return true;
        }
      }
      return false;
    };

    const backRankWeak = {
      white: checkBackRankWeak('w'),
      black: checkBackRankWeak('b'),
    };

    // Rook coordination / open file activation
    const rooksOnOpenFiles = [];
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const ch = board[r][c];
        if (ch === 'R' && (openFiles.includes(FILES[c]) || semiOpenW.includes(FILES[c]))) {
          rooksOnOpenFiles.push(`White rook on ${FILES[c]}-file`);
        } else if (ch === 'r' && (openFiles.includes(FILES[c]) || semiOpenB.includes(FILES[c]))) {
          rooksOnOpenFiles.push(`Black rook on ${FILES[c]}-file`);
        }
      }
    }

    return {
      valid: true,
      turn: state.turn === 'b' ? 'black' : 'white',
      phase: baseIns ? baseIns.phase : 'middlegame',
      phaseLabel: baseIns ? baseIns.phaseLabel : 'Middlegame',
      endgameType: baseIns ? baseIns.endgameType : null,
      opening: baseIns ? baseIns.opening : null,
      materialDiffCp: baseIns ? baseIns.materialDiffCp : 0,
      passedPawns: baseIns ? baseIns.passedPawns : { white: [], black: [] },
      development: baseIns ? baseIns.development : { white: 0, black: 0 },
      kingCastled: baseIns ? baseIns.kingCastled : { white: false, black: false },
      centerControl: { white: centerWhite, black: centerBlack },
      spaceControl: { white: spaceWhite, black: spaceBlack },
      openFiles,
      semiOpenFiles: { white: semiOpenW, black: semiOpenB },
      outposts,
      backRankWeak,
      rooksOnOpenFiles,
      baseInsights: baseIns ? baseIns.insights : [],
    };
  }

  // ---------------------------------------------------------------------------
  // Verified Tactical Motif & Transition Validator
  // ---------------------------------------------------------------------------

  function validateEngineCandidates(fen, engineLines, sourceMeta = null) {
    if (ns.suggestions && typeof ns.suggestions.buildSuggestions === 'function') {
      return ns.suggestions.buildSuggestions(fen, engineLines, {
        maxCandidates: 5,
        engineSource: sourceMeta ? sourceMeta.engineSource : undefined,
        modelVersion: sourceMeta ? sourceMeta.modelVersion : undefined,
        modelHash: sourceMeta ? sourceMeta.modelHash : undefined,
      });
    }
    return { fen, valid: false, terminal: false, candidates: [] };
  }

  function resolveSourceMeta(params = {}) {
    const rawFromLines = (lines) => {
      if (!Array.isArray(lines) || lines.length === 0) return null;
      const first = lines[0];
      if (!first) return null;
      return first.engineSource || (isNeuralSource(first.source) ? first.source : null);
    };
    const nc = params.neuralContext && typeof params.neuralContext === 'object' ? params.neuralContext : null;
    const raw = params.engineSource
      || (params.provenance && params.provenance.engineSource)
      || (nc && (nc.engineSource || (isNeuralSource(nc.source) ? nc.source : null)))
      || rawFromLines(params.engineLines)
      || rawFromLines(params.engineLinesBefore)
      || rawFromLines(params.engineLinesAfter)
      || 'unknown';
    const engineSource = VALID_SOURCES.includes(raw) ? raw : 'unknown';
    const isNeuralSrc = isNeuralSource(engineSource);
    const defaultVer = engineSource === 'chessio-neural-v2c' ? 'CHN2-v2-L384-H64x64-G26-P48-i8' : 'CHNN-v1';
    const modelVersion = isNeuralSrc
      ? (params.modelVersion || params.provenance?.modelVersion || nc?.modelVersion || defaultVer)
      : null;
    const modelHash = isNeuralSrc
      ? (params.modelHash || params.provenance?.modelHash || nc?.modelHash || null)
      : null;
    const searchDepth = isNeuralSrc
      ? (params.searchDepth ?? nc?.searchDepth ?? params.engineLines?.[0]?.depth ?? 1)
      : (params.searchDepth ?? params.engineLines?.[0]?.depth ?? null);
    const quiescenceDepth = isNeuralSrc
      ? (params.quiescenceDepth ?? nc?.quiescenceDepth ?? params.engineLines?.[0]?.quiescenceDepth ?? 2)
      : null;
    const policyHints = isNeuralSrc && Array.isArray(nc?.policyHints)
      ? nc.policyHints
      : (isNeuralSrc && Array.isArray(params.policyHints) ? params.policyHints : []);

    const actorShort = SOURCE_LABELS[engineSource] || 'Unknown';
    const actorName = isNeuralSrc
      ? (modelVersion ? `${actorShort} (${modelVersion})` : actorShort)
      : (engineSource === 'stockfish'
          ? 'Stockfish'
          : (engineSource === 'human' ? 'Human Mode' : 'Evaluation analysis'));

    const depthLabel = isNeuralSrc
      ? `D${searchDepth ?? 1}+Q${quiescenceDepth ?? 2}`
      : (searchDepth != null ? `depth ${searchDepth}` : 'verified lines');

    return {
      engineSource,
      isNeural: isNeuralSrc,
      engineLabel: actorShort,
      actorName,
      modelVersion,
      modelHash,
      searchDepth,
      quiescenceDepth,
      policyHints,
      depthLabel,
      neuralContext: nc,
    };
  }

  function formatNeuralPolicyContext(meta) {
    if (!meta || !meta.isNeural || !Array.isArray(meta.policyHints) || meta.policyHints.length === 0) return '';
    const top = meta.policyHints.slice(0, 3).map((h) => `${h.san || h.uci} ${Math.round((h.prob || 0) * 100)}%`);
    return `Learned policy hints: ${top.join(', ')}`;
  }

  function formatNeuralWdlContext(meta, turnChar) {
    if (!meta || !meta.isNeural || !meta.neuralContext) return '';
    const nc = meta.neuralContext;
    const wdlW = nc.wdlWhite || null;
    const wdlS = nc.wdlStm || nc.wdl || null;
    if (!wdlW && !wdlS) return '';
    const parts = [];
    if (wdlW) {
      parts.push(`White W ${Math.round((wdlW.win || 0) * 100)}% / D ${Math.round((wdlW.draw || 0) * 100)}% / L ${Math.round((wdlW.loss || 0) * 100)}%`);
    }
    if (wdlS) {
      const stmWin = Math.round(((wdlS.win || 0) + 0.5 * (wdlS.draw || 0)) * 100);
      parts.push(`${sideWord(turnChar)} (STM) win prob ${stmWin}%`);
    }
    return parts.join(' · ');
  }

  function detectPVMotifs(fenBefore, bestCand, baseThreatReport) {
    const chess = ns.chess;
    const threatsApi = ns.threats;
    const motifs = [];
    if (!chess || !bestCand || !Array.isArray(bestCand.pvUci) || bestCand.pvUci.length === 0) {
      return motifs;
    }

    const s0 = chess.parseFEN(fenBefore);
    if (!s0) return motifs;
    const moverSide = s0.turn === 'b' ? 'black' : 'white';
    const enemyChar = s0.turn === 'w' ? 'b' : 'w';

    // Step 1: Analyze immediate move
    const m1 = chess.makeMove(s0, bestCand.pvUci[0]);
    if (!m1) return motifs;

    const wasInCheck = chess.isInCheck(s0.board, s0.turn);
    const givesCheck = chess.isInCheck(m1.state.board, enemyChar);
    const isMate = chess.isCheckmate(m1.state);

    if (isMate) {
      motifs.push({ key: 'checkmate', label: 'Checkmate', text: `${m1.san} delivers immediate checkmate`, confidence: 'confirmed' });
      return motifs;
    }
    if (wasInCheck) {
      motifs.push({ key: 'parry_check', label: 'Check Defense', text: `${m1.san} escapes/blocks the check safely`, confidence: 'confirmed' });
    }
    if (givesCheck) {
      motifs.push({ key: 'check', label: 'Forcing Check', text: `${m1.san} puts ${sideWord(enemyChar)} in check`, confidence: 'confirmed' });
    }

    // Analyze immediate after-move threat report (fork, pin, skewer, discovered attack, mate threat, hanging piece)
    const r1 = threatsApi ? threatsApi.analyzePosition(m1.fen, { maxThreats: 20 }) : null;
    if (r1 && r1.valid) {
      const ownCreated = r1.threats.filter((t) => t.attackingSide === moverSide);
      for (const t of ownCreated) {
        if (t.type === 'fork' || t.type === 'pin' || t.type === 'skewer' || t.type === 'discovered_attack' || t.type === 'mate_threat' || t.type === 'hanging_piece') {
          if (!motifs.some((x) => x.key === t.type && x.targetSquare === t.targetSquare)) {
            motifs.push({
              key: t.type,
              label: t.categoryLabel || capFirst(t.type.replace('_', ' ')),
              targetSquare: t.targetSquare,
              text: t.explanation,
              confidence: 'confirmed',
            });
          }
        }
      }
    }

    // Check Removal of Defender on capture/attack:
    // If m1 captures a piece that was defending a valuable enemy piece in baseThreatReport
    if (
      m1.move.captured &&
      baseThreatReport &&
      baseThreatReport.valid !== false &&
      baseThreatReport.squareMap &&
      typeof baseThreatReport.squareMap === 'object' &&
      !Array.isArray(baseThreatReport.squareMap) &&
      r1 &&
      r1.valid &&
      r1.squareMap &&
      typeof r1.squareMap === 'object'
    ) {
      const capturedSq = m1.move.to;
      const capPieceName = PIECE_NAMES[m1.move.captured.toLowerCase()] || 'piece';
      const enemySide = moverSide === 'white' ? 'black' : 'white';
      if (threatsApi && typeof threatsApi.getEffectiveDefenders === 'function' && s0.board) {
        for (const sqName of Object.keys(baseThreatReport.squareMap)) {
          if (sqName === capturedSq) continue;
          const sqInfo = baseThreatReport.squareMap[sqName];
          if (!sqInfo || typeof sqInfo !== 'object') continue;
          const beforeColor = sqInfo.color || sqInfo.owner;
          if (beforeColor !== enemySide) continue;
          if (typeof sqInfo.piece !== 'string' || !sqInfo.piece || sqInfo.type === 'k' || sqInfo.piece.toLowerCase() === 'k') continue;
          const coords = chess.sqToCoords(sqName);
          if (!coords || !s0.board[coords[0]]) continue;
          const boardPiece = s0.board[coords[0]][coords[1]];
          if (!boardPiece || boardPiece !== sqInfo.piece) continue;
          const defsBefore = threatsApi.getEffectiveDefenders(s0.board, coords[0], coords[1], enemyChar);
          if (Array.isArray(defsBefore) && defsBefore.some((d) => d.sq === capturedSq) && defsBefore.length === 1) {
            const victimAfter = r1.squareMap[sqName];
            const afterColor = victimAfter && (victimAfter.color || victimAfter.owner);
            const afterAttCount = victimAfter && Array.isArray(victimAfter.attackers) ? victimAfter.attackers.length : 0;
            const afterDefCount = victimAfter && Array.isArray(victimAfter.defenders)
              ? victimAfter.defenders.length
              : (victimAfter && victimAfter.isDefended ? 1 : 0);
            if (victimAfter && afterColor === enemySide && afterAttCount > 0 && afterDefCount === 0 && victimAfter.isHanging === true) {
              motifs.push({
                key: 'removal_of_defender',
                label: 'Removal of Defender',
                targetSquare: sqName,
                text: `Capturing the ${capPieceName} on ${capturedSq} removes the sole defender of the ${PIECE_NAMES[sqInfo.piece.toLowerCase()] || 'piece'} on ${sqName}.`,
                confidence: 'confirmed',
              });
              break;
            }
          }
        }
      }
    }

    // Check Deflection / Decoy across verified PV (pv[0] -> pv[1] -> pv[2])
    if (bestCand.pvUci.length >= 3) {
      const m2 = chess.makeMove(m1.state, bestCand.pvUci[1]);
      const m3 = m2 ? chess.makeMove(m2.state, bestCand.pvUci[2]) : null;
      if (m2 && m3) {
        const oppCapturedOrForcedAway = (m2.move.captured && m2.move.to === m1.move.to) || m2.move.piece.toLowerCase() === 'k';
        const thirdDeliversBigTactic =
          chess.isCheckmate(m3.state) ||
          chess.isInCheck(m3.state.board, enemyChar) ||
          (m3.move.captured && (PIECE_VALUES[m3.move.captured.toLowerCase()] || 0) >= 300);
        if (oppCapturedOrForcedAway && thirdDeliversBigTactic) {
          const movedFromSq = m2.move.from;
          const isDeflection = m2.move.piece.toLowerCase() !== 'k'
            ? `Forces ${sideWord(enemyChar)}'s ${PIECE_NAMES[m2.move.piece.toLowerCase()]} off ${movedFromSq} (${m2.san}), enabling ${m3.san}.`
            : `Draws ${sideWord(enemyChar)}'s king onto ${m2.move.to} (${m2.san}), allowing ${m3.san}.`;
          motifs.push({
            key: m2.move.piece.toLowerCase() === 'k' ? 'decoy' : 'deflection',
            label: m2.move.piece.toLowerCase() === 'k' ? 'Decoy' : 'Deflection',
            text: isDeflection,
            confidence: 'confirmed',
          });
        }
      }
    }

    // Check Back-Rank weakness exploitation
    if (r1 && r1.valid) {
      const posAfter = extractDetailedPositionalFeatures(m1.fen);
      const enemySide = enemyChar === 'w' ? 'white' : 'black';
      if (posAfter && posAfter.backRankWeak[enemySide] && givesCheck) {
        motifs.push({
          key: 'back_rank',
          label: 'Back-Rank Weakness',
          text: `${m1.san} exploits the enemy king's back-rank congestion.`,
          confidence: 'confirmed',
        });
      }
    }

    return motifs;
  }

  // ---------------------------------------------------------------------------
  // Learning-Level Language Adapter
  // ---------------------------------------------------------------------------

  function pickLevelText(level, variants) {
    const lv = normLevel(level);
    return variants[lv] || variants.intermediate || variants.beginner || '';
  }

  // ---------------------------------------------------------------------------
  // 1) EXPLAIN MOVE (Best, Excellent, Good, Inaccuracy, Mistake, Blunder, Missed, Forced, Only)
  // ---------------------------------------------------------------------------

  function explainMove(params = {}) {
    const chess = ns.chess;
    const anApi = ns.analysis;
    const threatsApi = ns.threats;
    const level = normLevel(params.learningLevel);
    const detail = normDetail(params.detail);

    const fenBefore = params.fenBefore;
    if (!chess || !fenBefore) {
      return { ok: false, invalidFen: true, error: 'Invalid or missing starting FEN position.' };
    }
    const stateBefore = chess.parseFEN(fenBefore);
    if (!stateBefore) {
      return { ok: false, invalidFen: true, error: 'Could not parse board position (invalid FEN).' };
    }

    const playedRes = params.playedUciOrSan ? chess.makeMove(stateBefore, params.playedUciOrSan) : null;
    if (!playedRes) {
      return { ok: false, invalidMove: true, error: 'Selected move is illegal or unavailable for this position.' };
    }

    const legalBefore = chess.generateLegalMoves(stateBefore);
    const isForcedMove = legalBefore.length === 1;
    const moverChar = stateBefore.turn;
    const moverLabel = sideWord(moverChar);
    const enemyLabel = sideWord(moverChar === 'w' ? 'b' : 'w');

    const sourceMeta = resolveSourceMeta(params);

    // Reject cross-source contamination when Neural lines are not verified for requested source
    const linesBefore = Array.isArray(params.engineLinesBefore) ? params.engineLinesBefore : [];
    const evalBefore = params.evalBefore || (linesBefore[0] && linesBefore[0].score) || null;
    const evalAfter = params.evalAfter ||
      (Array.isArray(params.engineLinesAfter) && params.engineLinesAfter[0] && params.engineLinesAfter[0].score) ||
      (anApi ? anApi.resolveTerminalScore(playedRes.fen) : null);

    // Require evaluation unless checkmate/stalemate/forced 1-legal-move
    const playedIsCheckmate = chess.isCheckmate(playedRes.state);
    if ((!evalBefore || !evalAfter) && !isForcedMove && !playedIsCheckmate) {
      return {
        ok: false,
        missingEngine: true,
        fen: fenBefore,
        playedSan: playedRes.san,
        engineSource: sourceMeta.engineSource,
        provenance: { engineSource: sourceMeta.engineSource, engineLabel: sourceMeta.engineLabel, modelVersion: sourceMeta.modelVersion, modelHash: sourceMeta.modelHash },
        error: `${sourceMeta.actorShort || sourceMeta.actorName} evaluation before/after this move is unavailable yet. Run Analyze or Scan first to generate a grounded explanation.`,
      };
    }

    const sugBefore = linesBefore.length > 0 ? validateEngineCandidates(fenBefore, linesBefore, sourceMeta) : null;
    const bestCand = sugBefore && sugBefore.candidates[0] ? sugBefore.candidates[0] : null;
    const secondCand = sugBefore && sugBefore.candidates[1] ? sugBefore.candidates[1] : null;
    const bestMoveBefore = params.bestMoveBefore || (bestCand && bestCand.uci) || (isForcedMove ? playedRes.uci : null);
    const bestSanBefore = bestMoveBefore ? (chess.moveToSAN(stateBefore, bestMoveBefore) || bestMoveBefore) : playedRes.san;

    const isOnlyMove = !isForcedMove && !!(bestCand && secondCand && secondCand.cpDelta >= 150 && bestMoveBefore === playedRes.uci);

    const cls = (anApi && evalBefore && evalAfter)
      ? anApi.classifyMoveQuality(evalBefore, evalAfter, moverChar, playedRes.uci, bestMoveBefore)
      : (playedIsCheckmate || isForcedMove
        ? { key: 'best', label: 'Best', symbol: '★', tone: 'best', cpLoss: 0 }
        : { key: 'good', label: 'Good', symbol: '', tone: 'good', cpLoss: 0 });

    const beforeThreatReport = threatsApi ? threatsApi.analyzePosition(fenBefore, { maxThreats: 20 }) : null;
    const afterThreatReport = threatsApi ? threatsApi.analyzePosition(playedRes.fen, { maxThreats: 20 }) : null;

    const posBefore = extractDetailedPositionalFeatures(fenBefore);
    const posAfter = extractDetailedPositionalFeatures(playedRes.fen);

    const playedCandSim = {
      uci: playedRes.uci,
      san: playedRes.san,
      pvUci: [playedRes.uci],
      score: evalAfter || evalBefore,
      evalText: formatEvalText(evalAfter || evalBefore),
      cpDelta: cls.cpLoss || 0,
    };
    const playedMotifs = detectPVMotifs(fenBefore, playedCandSim, beforeThreatReport);
    const bestMotifs = bestCand ? detectPVMotifs(fenBefore, bestCand, beforeThreatReport) : [];

    // Check missed checkmate or missed tactical opportunity
    const beforeMoverCP = evalBefore ? toMoverCP(evalBefore, moverChar) : 0;
    const afterMoverCP = evalAfter ? toMoverCP(evalAfter, moverChar) : 0;
    const missedMate = !!(
      evalBefore &&
      evalBefore.type === 'mate' &&
      beforeMoverCP > 5000 &&
      (!evalAfter || evalAfter.type !== 'mate' || afterMoverCP < 0)
    );
    const missedTactic = !missedMate && cls.cpLoss >= 100 && bestMotifs.some((m) =>
      ['fork', 'pin', 'skewer', 'discovered_attack', 'removal_of_defender', 'deflection', 'decoy', 'mate_threat', 'hanging_piece'].includes(m.key)
    );

    // Check opponent threats allowed after played move (critical/high opponent motifs)
    const allowedEnemyThreats = (afterThreatReport && afterThreatReport.valid)
      ? afterThreatReport.threats.filter((t) =>
          t.attackingSide === sideKey(moverChar === 'w' ? 'b' : 'w') &&
          (t.severity === 'critical' || t.severity === 'high' || t.type === 'hanging_piece')
        )
      : [];

    // Special display classification tags
    let badgeLabel = cls.label;
    let specialTag = null;
    if (isForcedMove) {
      badgeLabel = `${cls.label} · Forced`;
      specialTag = 'Forced Move';
    } else if (isOnlyMove) {
      badgeLabel = `${cls.label} · Only Move`;
      specialTag = 'Only Move';
    } else if (missedMate) {
      badgeLabel = 'Blunder · Missed Mate';
      specialTag = 'Missed Checkmate';
    } else if (missedTactic) {
      badgeLabel = `${cls.label} · Missed Tactic`;
      specialTag = 'Missed Tactical Opportunity';
    }

    const pieceName = PIECE_NAMES[playedRes.move.piece.toLowerCase()] || 'piece';
    const capName = playedRes.move.captured ? (PIECE_NAMES[playedRes.move.captured.toLowerCase()] || 'piece') : null;
    const evalChangeStr = (evalBefore && evalAfter)
      ? `${formatEvalText(evalBefore)} → ${formatEvalText(evalAfter)}`
      : formatEvalText(evalAfter || evalBefore);

    // A. What happened?
    let partA = `${moverLabel} played ${playedRes.san}`;
    if (playedRes.move.isCastle) {
      partA = `${moverLabel} castled ${playedRes.move.isCastle === 'K' ? 'kingside' : 'queenside'} (${playedRes.san}), tucking the king away and bringing the rook toward the center.`;
    } else if (playedRes.move.promo) {
      partA = `${moverLabel} pushed a pawn to ${playedRes.move.to} and promoted to a ${PIECE_NAMES[playedRes.move.promo] || 'queen'} (${playedRes.san}).`;
    } else if (capName) {
      partA = `${moverLabel}'s ${pieceName} captured ${enemyLabel}'s ${capName} on ${playedRes.move.to} (${playedRes.san}).`;
    } else {
      partA = `${moverLabel} moved the ${pieceName} from ${playedRes.move.from} to ${playedRes.move.to} (${playedRes.san}).`;
    }
    if (playedIsCheckmate) {
      partA += ' This delivers checkmate and ends the game immediately.';
    } else if (chess.isInCheck(playedRes.state.board, moverChar === 'w' ? 'b' : 'w')) {
      partA += ` This puts ${enemyLabel}'s king in check.`;
    }

    // B. Why good or bad?
    let partB = '';
    const actor = sourceMeta.actorName;
    if (isForcedMove) {
      partB = `${playedRes.san} is the only legal move available, so ${moverLabel} has no alternative choice.`;
    } else if (isOnlyMove) {
      partB = pickLevelText(level, {
        beginner: `${playedRes.san} is essentially the only safe move here — other moves lose a lot of ground (Eval ${evalChangeStr}).`,
        intermediate: `${playedRes.san} is an only move: ${actor} shows every alternative dropping by at least ${(secondCand.cpDelta / 100).toFixed(2)} pawns (Eval ${evalChangeStr}).`,
        advanced: `${playedRes.san} is critical/only-move accurate (${sourceMeta.depthLabel}); runner-up ${secondCand.san} surrenders ${(secondCand.cpDelta / 100).toFixed(2)} pawns (Eval ${evalChangeStr}).`,
      });
    } else if (missedMate) {
      partB = `${moverLabel} missed a forced checkmate available with ${bestSanBefore} (${evalChangeStr}).`;
    } else if (cls.key === 'best' || cls.key === 'excellent' || cls.key === 'good') {
      const evalNote = evalAfter ? `Eval stays at ${formatEvalText(evalAfter)}.` : '';
      partB = cls.key === 'best'
        ? pickLevelText(level, {
            beginner: `${playedRes.san} is the strongest move ${actor} finds. ${evalNote}`,
            intermediate: `${playedRes.san} matches ${actor}'s top choice (${cls.cpLoss} cp loss). ${evalNote}`,
            advanced: `${playedRes.san} maintains optimal precision per ${actor} (${cls.cpLoss} cp delta; ${evalChangeStr}).`,
          })
        : pickLevelText(level, {
            beginner: `${playedRes.san} is a solid, playable move (${evalChangeStr}).`,
            intermediate: `${playedRes.san} is ${cls.label.toLowerCase()}, losing only ${(cls.cpLoss / 100).toFixed(2)} pawns vs best (${evalChangeStr}).`,
            advanced: `${playedRes.san} rates ${cls.label.toLowerCase()} (−${cls.cpLoss} cp vs ${bestSanBefore}; ${evalChangeStr}).`,
          });
    } else {
      const lossPawns = (cls.cpLoss / 100).toFixed(2);
      partB = pickLevelText(level, {
        beginner: `${playedRes.san} is a ${cls.label.toLowerCase()} that weakens ${moverLabel}'s position (${evalChangeStr}).`,
        intermediate: `${playedRes.san} is classified as a ${cls.label.toLowerCase()}, costing ~${lossPawns} pawns compared to ${bestSanBefore} (${evalChangeStr}).`,
        advanced: `${playedRes.san} is a ${cls.label.toLowerCase()} (−${cls.cpLoss} cp vs ${bestSanBefore}; White score shifts ${evalChangeStr}).`,
      });
    }

    const wdlMoveNote = formatNeuralWdlContext(sourceMeta, moverChar);
    if (wdlMoveNote) {
      partB = `${partB} [${wdlMoveNote}]`;
    }

    // C. Alternative & Continuation
    let partC = '';
    const bestPvText = bestCand && Array.isArray(bestCand.pvSan) && bestCand.pvSan.length > 0
      ? bestCand.pvSan.slice(0, 4).join(' ')
      : bestSanBefore;
    if (playedRes.uci === bestMoveBefore || cls.key === 'best') {
      if (secondCand) {
        partC = `Alternative: ${secondCand.san} (${secondCand.evalText}, ${secondCand.deltaText}) was ${actor}'s next choice.`;
      } else {
        partC = `Suggested continuation: ${bestPvText}.`;
      }
    } else if (bestSanBefore) {
      partC = missedMate
        ? `Stronger continuation: ${bestSanBefore} sets up forced checkmate (${bestPvText}).`
        : `Better alternative: ${actor} recommends ${bestSanBefore} (${bestPvText}), keeping ${(cls.cpLoss / 100).toFixed(2)} more pawns of advantage.`;
    } else {
      partC = `No better alternative was identified by ${actor}.`;
    }

    // D. Tactical & Positional Consequences
    const consequenceBits = [];
    if (playedMotifs.length > 0 && (cls.key === 'best' || cls.key === 'excellent' || cls.key === 'good')) {
      consequenceBits.push(playedMotifs[0].text);
    }
    if ((missedTactic || cls.cpLoss >= 60) && bestMotifs.length > 0) {
      consequenceBits.push(`Missed idea (${bestSanBefore}): ${bestMotifs[0].text}`);
    }
    if (allowedEnemyThreats.length > 0 && (cls.key === 'inaccuracy' || cls.key === 'mistake' || cls.key === 'blunder')) {
      consequenceBits.push(`Allows ${enemyLabel} tactical counterplay: ${allowedEnemyThreats[0].explanation}`);
    }
    if (posBefore && posAfter) {
      const mKey = sideKey(moverChar);
      if (!posBefore.kingCastled[mKey] && posAfter.kingCastled[mKey]) {
        consequenceBits.push(`Improves ${moverLabel}'s king safety.`);
      } else if (posAfter.development[mKey] > posBefore.development[mKey]) {
        consequenceBits.push(`Advances ${moverLabel}'s piece development (${posAfter.development[mKey]}/4 minors active).`);
      } else if (posAfter.centerControl[mKey] - posBefore.centerControl[mKey] >= 2) {
        consequenceBits.push(`Strengthens ${moverLabel}'s control of the center.`);
      } else if (!posBefore.backRankWeak[mKey] && posAfter.backRankWeak[mKey]) {
        consequenceBits.push(`Creates back-rank congestion for ${moverLabel}'s king.`);
      }
    }
    if (consequenceBits.length === 0) {
      consequenceBits.push(
        cls.cpLoss >= 60
          ? 'No forced motif beyond direct positional/evaluation loss verified from cached lines.'
          : 'Maintains piece coordination and structural balance.'
      );
    }
    const partD = consequenceBits.slice(0, detail === 'detailed' ? 3 : 2).join(' ');

    // E. Educational Lesson
    let partE = '';
    if (missedMate) {
      partE = pickLevelText(level, {
        beginner: 'Lesson: Always check all checks before moving — a forcing check can end the game immediately.',
        intermediate: 'Lesson: Scan forcing checks and mating nets in candidate calculation before settling on quiet moves.',
        advanced: 'Lesson: Prioritize forcing king-hunt continuations cleanly before allowing defensive consolidation.',
      });
    } else if (allowedEnemyThreats.some((t) => t.type === 'hanging_piece' || t.type === 'fork' || t.type === 'discovered_attack')) {
      partE = pickLevelText(level, {
        beginner: 'Lesson: Before playing a move, check if any of your pieces becomes unprotected or vulnerable to an opponent counterattack.',
        intermediate: 'Lesson: Perform a quick blunder check on undefended targets and opponent forcing checks/captures after your candidate move.',
        advanced: 'Lesson: Prophylaxis matters — evaluate opponent tactical resources (forks, discoveries, loose pieces) along every forcing reply.',
      });
    } else if (missedTactic) {
      partE = pickLevelText(level, {
        beginner: 'Lesson: Look for moves that attack two things at once or capture undefended opponent pieces.',
        intermediate: 'Lesson: When pieces line up or remain loosely guarded, calculate checks, captures, and threats first.',
        advanced: 'Lesson: Concrete tactical calculation beats general intuition when forcing sequences win material directly.',
      });
    } else if (playedRes.move.isCastle) {
      partE = 'Lesson: Castling early connects your rooks and removes your king from central tactical files.';
    } else if (cls.key === 'best' || cls.key === 'excellent') {
      partE = pickLevelText(level, {
        beginner: 'Lesson: Active moves that protect your king and control central squares keep your position easy to play.',
        intermediate: 'Lesson: Combine piece activity with king safety and watch for your opponent’s immediate threats.',
        advanced: 'Lesson: Precision comes from comparing concrete continuations rather than trusting first impressions.',
      });
    } else {
      partE = pickLevelText(level, {
        beginner: 'Lesson: Take a moment to compare your move against at least one other safe developing or defensive move.',
        intermediate: `Lesson: Compare candidate moves objectively — here ${bestSanBefore} preserved better coordination and fewer weaknesses.`,
        advanced: `Lesson: Evaluate structural and tactical trade-offs between candidate continuations (${bestSanBefore} held ~${(cls.cpLoss / 100).toFixed(2)}p edge).`,
      });
    }

    const shortText = `${partA} ${partB}`;
    return {
      ok: true,
      kind: 'move',
      engineSource: sourceMeta.engineSource,
      engineLabel: sourceMeta.engineLabel,
      modelVersion: sourceMeta.modelVersion,
      modelHash: sourceMeta.modelHash,
      provenance: {
        engineSource: sourceMeta.engineSource,
        engineLabel: sourceMeta.engineLabel,
        modelVersion: sourceMeta.modelVersion,
        modelHash: sourceMeta.modelHash,
        searchDepth: sourceMeta.searchDepth,
        quiescenceDepth: sourceMeta.quiescenceDepth,
      },
      wdlSummary: wdlMoveNote || null,
      fen: fenBefore,
      fenAfter: playedRes.fen,
      playedUci: playedRes.uci,
      playedSan: playedRes.san,
      bestUci: bestMoveBefore,
      bestSan: bestSanBefore,
      evalBeforeText: formatEvalText(evalBefore),
      evalAfterText: formatEvalText(evalAfter),
      classification: { ...cls, badgeLabel, specialTag },
      motifs: playedMotifs,
      missedMotifs: (missedTactic || missedMate) ? bestMotifs : [],
      allowedThreats: allowedEnemyThreats.slice(0, 3),
      suggestedContinuation: bestPvText,
      shortSummary: shortText,
      sections: {
        whatHappened: partA,
        whyGoodOrBad: partB,
        alternative: partC,
        consequence: partD,
        lesson: partE,
      },
      learningLevel: level,
      detail,
      verification: {
        verifiedByEngine: !!(evalBefore && evalAfter),
        confidence: (playedMotifs.length || bestMotifs.length || allowedEnemyThreats.length) ? 'verified' : 'engine_eval_only',
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 2) EXPLAIN POSITION
  // ---------------------------------------------------------------------------

  function explainPosition(params = {}) {
    const chess = ns.chess;
    const threatsApi = ns.threats;
    const level = normLevel(params.learningLevel);
    const detail = normDetail(params.detail);
    const fen = params.fen;

    if (!chess || !fen || !chess.parseFEN(fen)) {
      return { ok: false, invalidFen: true, error: 'Invalid FEN position — cannot build explanation.' };
    }

    const state = chess.parseFEN(fen);
    const posFeatures = extractDetailedPositionalFeatures(fen, params.historyMoves || []);
    const threatReport = threatsApi ? threatsApi.analyzePosition(fen, { maxThreats: 20 }) : null;
    const turnSide = state.turn === 'b' ? 'Black' : 'White';

    // Handle terminal positions factually even without Stockfish search lines
    if (threatReport && threatReport.terminal) {
      const terminalMsg = threatReport.checkmate
        ? `Checkmate on the board — ${state.turn === 'b' ? 'White' : 'Black'} wins.`
        : 'Stalemate — the side to move has no legal moves and is not in check (draw).';
      return {
        ok: true,
        kind: 'position',
        terminal: true,
        fen,
        classification: { badgeLabel: threatReport.checkmate ? 'Checkmate' : 'Stalemate', tone: 'neutral' },
        shortSummary: terminalMsg,
        sections: {
          whatHappened: terminalMsg,
          whyGoodOrBad: 'No legal moves remain in this final position.',
          alternative: 'Review earlier moves in the game timeline to see where the result was decided.',
          consequence: posFeatures.baseInsights.join(' '),
          lesson: 'Lesson: Use the move navigation bar above to inspect turning points prior to the end of the game.',
        },
        learningLevel: level,
        detail,
      };
    }

    const sourceMeta = resolveSourceMeta(params);
    const lines = Array.isArray(params.engineLines) ? params.engineLines : [];
    const sug = lines.length > 0 ? validateEngineCandidates(fen, lines, sourceMeta) : null;
    const best = sug && sug.candidates[0] ? sug.candidates[0] : null;
    if (!best) {
      return {
        ok: false,
        missingEngine: true,
        fen,
        engineSource: sourceMeta.engineSource,
        provenance: { engineSource: sourceMeta.engineSource, engineLabel: sourceMeta.engineLabel, modelVersion: sourceMeta.modelVersion, modelHash: sourceMeta.modelHash },
        error: `${sourceMeta.actorName} analysis is not ready for this position yet. Wait for evaluation or click Analyze first.`,
      };
    }

    const second = sug.candidates[1] || null;
    const onlyMove = !!(second && second.cpDelta >= 150);
    const bestMotifs = detectPVMotifs(fen, best, threatReport);
    const activeThreats = threatReport && threatReport.valid ? threatReport.threats.slice(0, 4) : [];

    const matDiff = posFeatures.materialDiffCp;
    const matNote = matDiff === 0
      ? 'Material is equal'
      : `${matDiff > 0 ? 'White' : 'Black'} leads by +${(Math.abs(matDiff) / 100).toFixed(1)} pawns`;

    const opPrefix = posFeatures.opening ? `${posFeatures.opening.eco} ${posFeatures.opening.name} · ` : '';
    const wdlPosText = formatNeuralWdlContext(sourceMeta, state.turn);
    const policyPosText = formatNeuralPolicyContext(sourceMeta);
    const partA = `${opPrefix}${posFeatures.phaseLabel} position with ${turnSide} to move. ${matNote}. ${sourceMeta.engineLabel} evaluation: ${best.evalText}${wdlPosText ? ` (${wdlPosText})` : ''}.`;

    const motifSummary = bestMotifs.length > 0 ? bestMotifs[0].text : (best.explanation?.summary || '');
    const actor = sourceMeta.actorName;
    const depthMeta = sourceMeta.isNeural
      ? sourceMeta.depthLabel
      : `depth ${best.depth ?? '?'}`;
    const partB = onlyMove
      ? pickLevelText(level, {
          beginner: `${best.san} is essentially the only safe move here — runner-up ${second.san} falls far behind (${best.evalText}). ${motifSummary}`,
          intermediate: `${best.san} stands out as a critical/only move per ${actor} (runner-up ${second.san} drops ${(second.cpDelta / 100).toFixed(2)} pawns). ${motifSummary}`,
          advanced: `${best.san} (${best.evalText}, ${depthMeta}) is a critical only-move continuation; ${second.san} concedes ${(second.cpDelta / 100).toFixed(2)} pawns. ${motifSummary}`,
        })
      : pickLevelText(level, {
          beginner: `${best.san} is ${actor}'s best move here. ${motifSummary}`,
          intermediate: `${actor} recommends ${best.san} (${best.evalText}). ${motifSummary}`,
          advanced: `${best.san} (${best.evalText}, ${depthMeta}, ${sourceMeta.engineLabel}) is top choice. ${motifSummary}`,
        });

    const altNote = `${second
      ? `Main alternative: ${second.san} (${second.evalText}, ${second.deltaText}). Main PV: ${best.pvSan.slice(0, 4).join(' ')}.`
      : `Best line: ${best.pvSan.slice(0, 4).join(' ')}.`}${policyPosText ? ` (${policyPosText})` : ''}`;

    const posHighlights = [];
    if (activeThreats.length > 0) {
      posHighlights.push(`Active threat: ${activeThreats[0].explanation}`);
    }
    if (posFeatures.outposts.white.length || posFeatures.outposts.black.length) {
      const ops = [...posFeatures.outposts.white, ...posFeatures.outposts.black];
      posHighlights.push(`Strong outposts: ${ops.slice(0, 2).join(', ')}.`);
    }
    if (posFeatures.rooksOnOpenFiles.length > 0) {
      posHighlights.push(posFeatures.rooksOnOpenFiles.slice(0, 2).join(' · ') + '.');
    }
    if (posFeatures.passedPawns.white.length || posFeatures.passedPawns.black.length) {
      posHighlights.push(
        `Passed pawns: ${[
          posFeatures.passedPawns.white.length ? `White (${posFeatures.passedPawns.white.join(', ')})` : '',
          posFeatures.passedPawns.black.length ? `Black (${posFeatures.passedPawns.black.join(', ')})` : '',
        ].filter(Boolean).join(' · ')}.`
      );
    }
    if (posFeatures.backRankWeak.white || posFeatures.backRankWeak.black) {
      posHighlights.push(
        `Back-rank watch: ${[
          posFeatures.backRankWeak.white ? 'White' : '',
          posFeatures.backRankWeak.black ? 'Black' : '',
        ].filter(Boolean).join(' & ')} king lacks escape squares.`
      );
    }
    if (posHighlights.length === 0) {
      posHighlights.push(...posFeatures.baseInsights.slice(0, 2));
    }

    const partE = pickLevelText(level, {
      beginner: activeThreats.length > 0
        ? 'Lesson: Address immediate attacks and checks before starting a new plan.'
        : 'Lesson: Keep pieces active near the center and protect your king.',
      intermediate: posFeatures.phase === 'endgame'
        ? 'Lesson: In endgames, activate your king toward the center and push or blockade passed pawns.'
        : 'Lesson: Look for open files, outposts, and loose opponent pieces to guide your candidate moves.',
      advanced: 'Lesson: Anchor concrete variation calculation on tactical motifs (checks, pins, outposts, open-file control) and structural imbalances.',
    });

    return {
      ok: true,
      kind: 'position',
      engineSource: sourceMeta.engineSource,
      engineLabel: sourceMeta.engineLabel,
      modelVersion: sourceMeta.modelVersion,
      modelHash: sourceMeta.modelHash,
      provenance: {
        engineSource: sourceMeta.engineSource,
        engineLabel: sourceMeta.engineLabel,
        modelVersion: sourceMeta.modelVersion,
        modelHash: sourceMeta.modelHash,
        searchDepth: sourceMeta.searchDepth,
        quiescenceDepth: sourceMeta.quiescenceDepth,
      },
      wdlSummary: wdlPosText || null,
      fen,
      bestUci: best.uci,
      bestSan: best.san,
      evalText: best.evalText,
      classification: { badgeLabel: onlyMove ? 'Only Move Available' : `Best: ${best.san}`, tone: 'best' },
      positionalFeatures: posFeatures,
      motifs: bestMotifs,
      activeThreats,
      suggestedContinuation: best.pvSan.slice(0, 5).join(' '),
      shortSummary: `${partA} ${partB}`,
      sections: {
        whatHappened: partA,
        whyGoodOrBad: partB,
        alternative: altNote,
        consequence: posHighlights.slice(0, detail === 'detailed' ? 4 : 2).join(' '),
        lesson: partE,
      },
      learningLevel: level,
      detail,
    };
  }

  // ---------------------------------------------------------------------------
  // 3) COMPARE CANDIDATE MOVES (Reuses cached MultiPV without extra search)
  // ---------------------------------------------------------------------------

  function compareCandidates(params = {}) {
    const chess = ns.chess;
    const level = normLevel(params.learningLevel);
    const detail = normDetail(params.detail);
    const fen = params.fen;

    if (!chess || !fen || !chess.parseFEN(fen)) {
      return { ok: false, invalidFen: true, error: 'Invalid FEN position.' };
    }
    const sourceMeta = resolveSourceMeta(params);
    const lines = Array.isArray(params.engineLines) ? params.engineLines : [];
    const sug = validateEngineCandidates(fen, lines, sourceMeta);
    if (!sug.valid || sug.candidates.length === 0) {
      return {
        ok: false,
        missingEngine: true,
        fen,
        engineSource: sourceMeta.engineSource,
        provenance: { engineSource: sourceMeta.engineSource, engineLabel: sourceMeta.engineLabel, modelVersion: sourceMeta.modelVersion, modelHash: sourceMeta.modelHash },
        error: `Candidate comparison requires ${sourceMeta.engineLabel === 'Unknown' ? 'engine' : sourceMeta.engineLabel} lines first. Run Analyze to populate candidates.`,
      };
    }
    if (sug.candidates.length < 2) {
      const only = sug.candidates[0];
      return {
        ok: true,
        kind: 'compare',
        engineSource: sourceMeta.engineSource,
        engineLabel: sourceMeta.engineLabel,
        modelVersion: sourceMeta.modelVersion,
        modelHash: sourceMeta.modelHash,
        fen,
        singleCandidate: true,
        primary: only,
        secondary: null,
        bestSan: only.san,
        evalText: only.evalText,
        candidates: sug.candidates,
        classification: { badgeLabel: 'Single Line Available', tone: 'neutral' },
        shortSummary: `Only one candidate line (${only.san}, ${only.evalText}) from ${sourceMeta.actorName} is currently available. Increase MultiPV >= 2 to compare alternatives.`,
        sections: {
          whatHappened: `Current line: #1 ${only.san} (${only.evalText}).`,
          whyGoodOrBad: only.explanation?.summary || 'Top engine choice.',
          alternative: 'Increase MultiPV in Engine settings to compare additional candidate moves without re-guessing.',
          consequence: `Line: ${only.pvSan.slice(0, 5).join(' ')}`,
          lesson: 'Lesson: Comparing 2–3 candidate moves trains calculation discipline.',
        },
        learningLevel: level,
        detail,
      };
    }

    const idxA = Math.max(0, Math.min(sug.candidates.length - 1, params.primaryIdx ?? 0));
    let idxB = Math.max(0, Math.min(sug.candidates.length - 1, params.secondaryIdx ?? 1));
    if (idxB === idxA) idxB = idxA === 0 ? 1 : 0;

    const candA = sug.candidates[idxA];
    const candB = sug.candidates[idxB];
    const better = candA.moverCP >= candB.moverCP ? candA : candB;
    const weaker = better === candA ? candB : candA;
    const diffCp = Math.max(0, Math.round(better.moverCP - weaker.moverCP));
    const diffPawns = (diffCp / 100).toFixed(2);

    const baseThreat = ns.threats ? ns.threats.analyzePosition(fen, { maxThreats: 16 }) : null;
    const betterMotifs = detectPVMotifs(fen, better, baseThreat);
    const weakerReasons = weaker.explanation?.weaknesses?.join(' ') || weaker.deltaText || '';

    const partA = `Comparing #${candA.rank} ${candA.san} (${candA.evalText}) vs #${candB.rank} ${candB.san} (${candB.evalText}).`;
    const partB = diffCp <= 18
      ? `${candA.san} and ${candB.san} are nearly equal in evaluation (~${diffPawns}p gap) — choice comes down to style.`
      : `${better.san} outperforms ${weaker.san} by ~${diffPawns} pawns in engine evaluation.`;
    const partC = `Main lines — ${candA.san}: ${candA.pvSan.slice(0, 4).join(' ')} | ${candB.san}: ${candB.pvSan.slice(0, 4).join(' ')}.`;
    const partD = [
      betterMotifs[0] ? `${better.san}: ${betterMotifs[0].text}` : (better.explanation?.reasons?.[0] || ''),
      weakerReasons ? `${weaker.san}: ${weakerReasons}` : '',
    ].filter(Boolean).join(' ');
    const partE = pickLevelText(level, {
      beginner: `Lesson: Look at how ${better.san} keeps pieces safer or creates a stronger threat than ${weaker.san}.`,
      intermediate: `Lesson: Always compare your first instinct (${weaker.san}) against a second candidate (${better.san}) before committing.`,
      advanced: `Lesson: Candidate selection hinges on concrete continuation differences (~${diffPawns}p swing between lines).`,
    });

    return {
      ok: true,
      kind: 'compare',
      engineSource: sourceMeta.engineSource,
      engineLabel: sourceMeta.engineLabel,
      modelVersion: sourceMeta.modelVersion,
      modelHash: sourceMeta.modelHash,
      fen,
      candidates: sug.candidates,
      primary: candA,
      secondary: candB,
      betterUci: better.uci,
      bestSan: better.san,
      evalText: better.evalText,
      diffCp,
      classification: { badgeLabel: `${better.san} +${diffPawns}p edge`, tone: diffCp > 60 ? 'best' : 'strong' },
      suggestedContinuation: candA.pvSan.slice(0, 5).join(' '),
      shortSummary: `${partA} ${partB}`,
      sections: {
        whatHappened: partA,
        whyGoodOrBad: partB,
        alternative: partC,
        consequence: partD || 'Compare resulting piece activity and opponent replies along both PVs.',
        lesson: partE,
      },
      learningLevel: level,
      detail,
    };
  }

  // ---------------------------------------------------------------------------
  // 4) INTERACTIVE COACH MODE (Question -> Evaluate User Reasoning -> Reveal)
  // ---------------------------------------------------------------------------

  const CONCEPT_KEYWORDS = {
    checkmate: ['mate', 'checkmate', 'mating'],
    check: ['check', 'forcing'],
    fork: ['fork', 'double attack', 'two pieces', 'both'],
    pin: ['pin', 'pinned'],
    skewer: ['skewer'],
    discovered_attack: ['discovered', 'uncover', 'reveal'],
    hanging_piece: ['hanging', 'undefended', 'free', 'unprotected', 'loose'],
    removal_of_defender: ['defender', 'defend', 'protect', 'guard', 'remove'],
    deflection: ['deflect', 'distract', 'draw away', 'decoy'],
    decoy: ['decoy', 'lure', 'draw'],
    back_rank: ['back rank', 'back-rank', 'mate threat'],
    king_safety: ['castle', 'castling', 'king safety', 'king', 'shelter'],
    center: ['center', 'centre', 'space', 'd4', 'e4', 'd5', 'e5'],
    development: ['develop', 'development', 'activate', 'activity', 'piece'],
    capture: ['win', 'capture', 'material', 'exchange', 'take'],
    defense: ['defend', 'protect', 'save', 'escape', 'block', 'retreat'],
  };

  function createCoachQuestion(params = {}) {
    const chess = ns.chess;
    const fen = params.fen;
    const level = normLevel(params.learningLevel);
    if (!chess || !fen || !chess.parseFEN(fen)) {
      return { ok: false, error: 'Valid FEN required for Coach Mode.' };
    }

    const sourceMeta = resolveSourceMeta(params);
    const lines = Array.isArray(params.engineLines) ? params.engineLines : [];
    const sug = validateEngineCandidates(fen, lines, sourceMeta);
    if (!sug.valid || sug.candidates.length === 0) {
      return {
        ok: false,
        missingEngine: true,
        engineSource: sourceMeta.engineSource,
        error: `Waiting for ${sourceMeta.engineLabel === 'Unknown' ? 'engine' : sourceMeta.engineLabel} evaluation before Coach Mode can ask a grounded question.`,
      };
    }

    const best = sug.candidates[0];
    const alt = sug.candidates[1] || null;
    const baseThreat = ns.threats ? ns.threats.analyzePosition(fen, { maxThreats: 16 }) : null;
    const motifs = detectPVMotifs(fen, best, baseThreat);

    // Derive verified concept tags from board + engine explanation (never fabricated)
    const expectedConcepts = [];
    for (const m of motifs) {
      if (CONCEPT_KEYWORDS[m.key] && !expectedConcepts.includes(m.key)) expectedConcepts.push(m.key);
    }
    const expStr = (best.explanation?.summary || '').toLowerCase();
    if (expStr.includes('castle') && !expectedConcepts.includes('king_safety')) expectedConcepts.push('king_safety');
    if (expStr.includes('centr') && !expectedConcepts.includes('center')) expectedConcepts.push('center');
    if ((expStr.includes('develop') || expStr.includes('activity')) && !expectedConcepts.includes('development')) expectedConcepts.push('development');
    if ((expStr.includes('wins material') || expStr.includes('captures')) && !expectedConcepts.includes('capture')) expectedConcepts.push('capture');
    if (expStr.includes('resolves') && !expectedConcepts.includes('defense')) expectedConcepts.push('defense');
    if (expectedConcepts.length === 0) expectedConcepts.push('activity');

    const prompt = alt
      ? `Why do you think ${best.san} is stronger than ${alt.san} here, or what key idea makes ${best.san} work?`
      : `What is the main tactical or positional reason ${best.san} is strong in this position?`;

    const choiceCandidates = sug.candidates.slice(0, 4).map((c) => ({
      uci: c.uci,
      san: c.san,
      rank: c.rank,
      cpDelta: c.cpDelta,
    }));

    return {
      ok: true,
      fen,
      engineSource: sourceMeta.engineSource,
      engineLabel: sourceMeta.engineLabel,
      modelVersion: sourceMeta.modelVersion,
      modelHash: sourceMeta.modelHash,
      neuralContext: sourceMeta.neuralContext,
      prompt,
      bestUci: best.uci,
      bestSan: best.san,
      altSan: alt ? alt.san : null,
      choiceCandidates,
      expectedConcepts,
      motifs,
      suggestionsData: sug,
      learningLevel: level,
      answered: false,
    };
  }

  function evaluateCoachAnswer(question, response = {}) {
    if (!question || !question.ok) return null;
    const selectedUci = response.selectedUci ? String(response.selectedUci).trim().toLowerCase() : null;
    const text = String(response.reasoningText || '').trim().toLowerCase();

    const candEval = (selectedUci && ns.suggestions && question.suggestionsData)
      ? ns.suggestions.evaluateQuizGuess(question.suggestionsData, selectedUci)
      : null;

    const matchedConcepts = [];
    const missedConcepts = [];
    for (const concept of question.expectedConcepts || []) {
      const kws = CONCEPT_KEYWORDS[concept] || [concept.replace('_', ' ')];
      if (text && kws.some((kw) => text.includes(kw))) {
        matchedConcepts.push(concept.replace(/_/g, ' '));
      } else {
        missedConcepts.push(concept.replace(/_/g, ' '));
      }
    }

    const posExplanation = explainPosition({
      fen: question.fen,
      engineSource: question.engineSource || 'unknown',
      modelVersion: question.modelVersion,
      modelHash: question.modelHash,
      neuralContext: question.neuralContext,
      engineLines: question.suggestionsData.candidates.map((c) => ({
        rank: c.rank,
        pv: c.pvUci,
        score: c.score,
        depth: c.depth,
        quiescenceDepth: c.quiescenceDepth,
        source: isNeuralSource(question.engineSource) ? question.engineSource : undefined,
      })),
      learningLevel: question.learningLevel,
      detail: 'detailed',
    });

    const qSrcLabel = isNeuralSource(question.engineSource)
      ? (SOURCE_LABELS[question.engineSource] || 'Chessio Neural')
      : (question.engineSource === 'stockfish' ? 'Stockfish' : 'the active engine');

    let verdict = 'Good Effort';
    const gotMoveRight = !!(candEval && candEval.isBest);
    const gotIdeaRight = matchedConcepts.length > 0;

    if (gotMoveRight && gotIdeaRight) verdict = 'Spot On!';
    else if (gotMoveRight || gotIdeaRight) verdict = 'Partially Right';
    else if (candEval && candEval.cpDelta != null && candEval.cpDelta <= 30) verdict = 'Close Alternative';
    else verdict = 'Review Idea';

    const understoodParts = [];
    if (gotMoveRight) understoodParts.push(`You spotted ${qSrcLabel}'s top move ${question.bestSan}.`);
    else if (candEval && candEval.cpDelta != null && candEval.cpDelta <= 30) understoodParts.push(`You picked a strong alternative (${candEval.guessedSan}, ${candEval.cpDelta} cp difference).`);
    if (gotIdeaRight) understoodParts.push(`Your reasoning correctly identified: ${matchedConcepts.join(', ')}.`);
    if (understoodParts.length === 0) understoodParts.push('Good practice trying to formulate a concrete plan before checking the engine.');

    const correctionParts = [];
    if (candEval && !gotMoveRight) {
      correctionParts.push(`Your choice ${candEval.guessedSan} drops ~${candEval.cpDelta != null ? (candEval.cpDelta / 100).toFixed(2) : '?'}p compared to ${question.bestSan}.`);
    }
    if (missedConcepts.length > 0 && question.motifs && question.motifs[0]) {
      correctionParts.push(`Key missed point (${missedConcepts.slice(0, 2).join(', ')}): ${question.motifs[0].text}`);
    } else if (missedConcepts.length > 0) {
      correctionParts.push(`Look closely at: ${missedConcepts.slice(0, 2).join(', ')}.`);
    }

    return {
      ok: true,
      verdict,
      gotMoveRight,
      gotIdeaRight,
      matchedConcepts,
      missedConcepts,
      understoodText: understoodParts.join(' '),
      correctionText: correctionParts.join(' ') || (posExplanation.sections?.whyGoodOrBad || ''),
      revealedExplanation: posExplanation,
    };
  }

  // ---------------------------------------------------------------------------
  // 5) GAME REVIEW ASSISTANT (Completed / Multi-Move Game Plan)
  // ---------------------------------------------------------------------------

  function buildGameReviewPlan(params = {}) {
    const anApi = ns.analysis;
    const moves = Array.isArray(params.moves) ? params.moves : [];
    const startFen = params.startFen || (ns.chess ? ns.chess.START_FEN : null);
    const level = normLevel(params.learningLevel);
    const playerFocus = params.playerColor === 'white' || params.playerColor === 'black' ? params.playerColor : null;
    const reqSource = VALID_SOURCES.includes(params.engineSource)
      ? params.engineSource
      : (params.gameSummary && VALID_SOURCES.includes(params.gameSummary.engineSource) ? params.gameSummary.engineSource : 'unknown');
    const isNeuralSrc = isNeuralSource(reqSource);
    const summary = params.gameSummary || (anApi && startFen
      ? (isNeuralSrc && typeof anApi.computeNeuralGameSummary === 'function'
          ? anApi.computeNeuralGameSummary(startFen, moves, params.evalLookupFn, { engineSource: reqSource })
          : anApi.computeGameSummary(startFen, moves, params.evalLookupFn))
      : null);

    if (!summary || moves.length === 0) {
      return {
        ok: false,
        empty: true,
        error: 'No game moves recorded yet to build a review report.',
      };
    }

    const opening = anApi ? anApi.identifyOpening(moves, moves[moves.length - 1]?.fenAfter || startFen) : null;
    const evaluatedCount = summary.evaluatedPlies || 0;
    const baseSrcLbl = SOURCE_LABELS[reqSource] || 'Chessio Neural';
    const sourceBadgeLabel = isNeuralSrc
      ? `${baseSrcLbl}${summary.modelVersion ? ` (${summary.modelVersion})` : ''}`
      : (reqSource === 'unknown' ? 'Legacy / Unattributed' : 'Stockfish');
    if (evaluatedCount === 0) {
      return {
        ok: true,
        okWithMissingEvals: true,
        missingEvals: true,
        engineSource: reqSource,
        modelVersion: summary.modelVersion || null,
        opening,
        evaluatedPlies: 0,
        totalPlies: summary.totalPlies,
        badges: {
          engineEval: 'Not scanned yet',
          accuracyEstimate: isNeuralSrc ? 'Neural move-loss unavailable until scanned' : 'Unavailable until moves are evaluated',
          interpretation: `Run Scan Game to evaluate every move with ${isNeuralSrc ? baseSrcLbl : 'Stockfish'}.`,
        },
        summaryTab: {
          headline: `${opening ? `${opening.eco} ${opening.name}` : 'Game'} (${moves.length} plies) pending ${sourceBadgeLabel} scan.`,
          openingAssessment: opening ? `Played ${opening.eco} ${opening.name}.` : 'Custom or uncatalogued opening.',
          middlegameAssessment: `Pending ${sourceBadgeLabel} scan.`,
          endgameAssessment: `Pending ${sourceBadgeLabel} scan.`,
        },
        momentsTab: { criticalMoments: [], bestMoves: [], missedOpportunities: [] },
        planTab: { tacticalWeaknesses: [], positionalWeaknesses: [], recommendations: [`Click "Scan" in Analysis Workspace to evaluate the game moves with ${isNeuralSrc ? baseSrcLbl : 'Stockfish'}.`] },
      };
    }

    const filterSide = (mv) => !playerFocus || mv.color === playerFocus;
    const phaseBuckets = { opening: [], middlegame: [], endgame: [] };
    for (const mv of summary.analyzedMoves) {
      if (!mv.classification || !filterSide(mv)) continue;
      const ph = anApi ? anApi.classifyGamePhase(mv.fenBefore)?.phase || 'middlegame' : 'middlegame';
      phaseBuckets[ph].push(mv);
    }

    const avgLossText = (arr, phaseLabel) => {
      if (arr.length === 0) return `No ${phaseLabel.toLowerCase()} moves recorded for review.`;
      const avg = Math.round(arr.reduce((s, m) => s + m.classification.cpLoss, 0) / arr.length);
      const blunders = arr.filter((m) => m.classification.key === 'blunder' || m.classification.key === 'mistake').length;
      if (avg <= 22 && blunders === 0) return `${phaseLabel}: Solid accuracy (${avg} avg cp loss across ${arr.length} moves).`;
      return `${phaseLabel}: ${avg} avg cp loss across ${arr.length} moves (${blunders} mistake/blunder${blunders === 1 ? '' : 's'}).`;
    };

    const criticalMoments = summary.criticalMoments.map((cm) => ({
      ...cm,
      headline: `${cm.fullmove}${cm.color === 'white' ? '.' : '...'} ${cm.san} (${cm.classification.label}: −${(cm.classification.cpLoss / 100).toFixed(2)}p, best ${cm.bestSan || '?'})`,
    }));

    const bestMoves = summary.analyzedMoves
      .filter((m) => m.classification && (m.classification.key === 'best' || m.classification.key === 'excellent') && filterSide(m))
      .slice(0, 5)
      .map((m) => ({
        ply: m.ply,
        san: m.san,
        fullmove: m.fullmove,
        color: m.color,
        text: `${m.fullmove}${m.color === 'white' ? '.' : '...'} ${m.san} (${m.classification.label})`,
      }));

    const missedOpportunities = summary.analyzedMoves
      .filter((m) => m.classification && m.classification.cpLoss >= 100 && filterSide(m))
      .slice(0, 4)
      .map((m) => ({
        ply: m.ply,
        text: `${m.fullmove}${m.color === 'white' ? '.' : '...'} ${m.san} missed ${m.bestSanBefore || 'stronger line'} (${(m.classification.cpLoss / 100).toFixed(2)}p swing).`,
      }));

    // Analyze recurring tactical & positional weaknesses from verified moves
    const tacticalWeaknesses = [];
    const positionalWeaknesses = [];
    const recs = [];

    const badMoves = summary.analyzedMoves.filter(
      (m) => m.classification && (m.classification.key === 'blunder' || m.classification.key === 'mistake' || m.classification.key === 'inaccuracy') && filterSide(m)
    );
    let lostToTacticsCount = 0;
    let uncastledLateCount = 0;
    for (const m of badMoves) {
      if (m.classification.cpLoss >= 180) lostToTacticsCount++;
      const feat = extractDetailedPositionalFeatures(m.fenAfter);
      if (feat && m.fullmove >= 10 && !feat.kingCastled[m.color]) uncastledLateCount++;
    }

    const sideLabelText = playerFocus ? `${sideWord(playerFocus)}` : 'either side';
    if (lostToTacticsCount > 0) {
      tacticalWeaknesses.push(`${lostToTacticsCount} major tactical swing(s) for ${sideLabelText} (≥1.80 pawns lost). Double-check loose pieces and forcing replies.`);
      recs.push('Practice tactical puzzles (forks, pins, hanging-piece checks) before rapid games.');
    } else {
      tacticalWeaknesses.push(`No major single-move tactical blunders detected for ${sideLabelText} among evaluated moves.`);
    }

    if (uncastledLateCount > 0) {
      positionalWeaknesses.push('Delayed castling left the king exposed past move 10 during critical moments.');
      recs.push('Prioritize king safety and castling within the first 8–10 moves unless tactical necessity dictates otherwise.');
    }

    const finalFeat = extractDetailedPositionalFeatures(moves[moves.length - 1]?.fenAfter || startFen);
    if (finalFeat && phaseBuckets.endgame.length > 0) {
      positionalWeaknesses.push(avgLossText(phaseBuckets.endgame, 'Endgame conversion'));
      recs.push('Practice endgame fundamentals: king centralization and calculating passed-pawn races carefully.');
    }
    if (recs.length === 0) {
      recs.push('Review the critical turning points in the timeline above and test alternative candidate lines with +PV.');
    }

    const accuracySummaryBadge = isNeuralSrc
      ? `Neural Avg Δ (non-ACPL, not Elo): W ${summary.neuralWhiteAvgLossCp != null ? `${summary.neuralWhiteAvgLossCp}cp` : '—'} · B ${summary.neuralBlackAvgLossCp != null ? `${summary.neuralBlackAvgLossCp}cp` : '—'}`
      : (() => {
          const wAccStr = summary.whiteAccuracy != null ? `White ~${summary.whiteAccuracy}% (${summary.whiteACPL} ACPL)` : 'White —';
          const bAccStr = summary.blackAccuracy != null ? `Black ~${summary.blackAccuracy}% (${summary.blackACPL} ACPL)` : 'Black —';
          return `Estimated accuracy (from ACPL, not an Elo rating): ${wAccStr} · ${bAccStr}`;
        })();

    return {
      ok: true,
      engineSource: reqSource,
      modelVersion: summary.modelVersion || null,
      opening,
      evaluatedPlies: evaluatedCount,
      totalPlies: summary.totalPlies,
      learningLevel: level,
      badges: {
        engineEval: `${sourceBadgeLabel} evaluated ${evaluatedCount}/${summary.totalPlies} plies`,
        accuracyEstimate: accuracySummaryBadge,
        interpretation: 'AI Educational Summary grounded strictly in verified evaluations & positions.',
      },
      summaryTab: {
        headline: `${opening ? `${opening.eco} ${opening.name}` : 'Game Review'} — ${evaluatedCount}/${summary.totalPlies} plies analyzed.`,
        openingAssessment: `${opening ? `${opening.eco} ${opening.name}. ` : ''}${avgLossText(phaseBuckets.opening, 'Opening')}`,
        middlegameAssessment: avgLossText(phaseBuckets.middlegame, 'Middlegame'),
        endgameAssessment: avgLossText(phaseBuckets.endgame, 'Endgame'),
      },
      momentsTab: {
        criticalMoments,
        bestMoves,
        missedOpportunities,
      },
      planTab: {
        tacticalWeaknesses,
        positionalWeaknesses,
        recommendations: recs.slice(0, 4),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Layer 2: Optional Privacy-Safe External LLM Adapter Abstraction
  // ---------------------------------------------------------------------------

  function buildSanitizedLLMPacket(localResult) {
    if (!localResult || !localResult.ok) return null;
    // Strip complete PGNs, headers, usernames, cookies, and API keys; send only verified position facts
    return {
      kind: localResult.kind || 'position',
      engineSource: localResult.engineSource || 'unknown',
      modelVersion: localResult.modelVersion || null,
      fen: localResult.fen,
      learningLevel: localResult.learningLevel,
      classification: localResult.classification?.label || localResult.classification?.badgeLabel || null,
      bestSan: localResult.bestSan || null,
      playedSan: localResult.playedSan || null,
      evalBefore: localResult.evalBeforeText || localResult.evalText || null,
      evalAfter: localResult.evalAfterText || null,
      continuation: localResult.suggestedContinuation || null,
      verifiedFacts: localResult.sections ? {
        whatHappened: localResult.sections.whatHappened,
        consequence: localResult.sections.consequence,
      } : null,
    };
  }

  async function enhanceExplanationWithLLM(localResult, options = {}) {
    const settings = options.settings || {};
    const endpoint = typeof options.backendEndpoint === 'string' ? options.backendEndpoint.trim() : '';
    const fetchFn = typeof options.fetchImpl === 'function' ? options.fetchImpl : null;

    if (!settings.llmProviderEnabled) {
      return { usedExternalLLM: false, reason: 'local_only', result: localResult };
    }
    if (!settings.externalAnalysisConsent) {
      return {
        usedExternalLLM: false,
        reason: 'consent_required',
        disclosure: 'External LLM phrasing requires explicit user consent. Using verified offline explanations.',
        result: localResult,
      };
    }
    if (!endpoint || !fetchFn) {
      return {
        usedExternalLLM: false,
        reason: 'no_secure_backend',
        disclosure: 'No configured backend proxy endpoint; using local offline explanations cleanly.',
        result: localResult,
      };
    }

    const packet = buildSanitizedLLMPacket(localResult);
    if (!packet) return { usedExternalLLM: false, reason: 'invalid_packet', result: localResult };

    try {
      const resp = await fetchFn(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chessioFacts: packet }),
      });
      if (!resp || !resp.ok) {
        return {
          usedExternalLLM: false,
          reason: 'backend_error',
          disclosure: 'External LLM proxy returned an error; fell back to local verified explanation.',
          result: localResult,
        };
      }
      const payload = await resp.json();
      if (!payload || typeof payload.text !== 'string' || !payload.text.trim()) {
        return { usedExternalLLM: false, reason: 'empty_response', result: localResult };
      }
      return {
        usedExternalLLM: true,
        reason: 'ok',
        disclosure: `Natural-language phrasing enhanced from verified ${localResult.engineLabel && localResult.engineLabel !== 'Unknown' ? localResult.engineLabel : 'engine'} facts via configured proxy.`,
        result: {
          ...localResult,
          llmSummary: payload.text.trim(),
        },
      };
    } catch (_) {
      return {
        usedExternalLLM: false,
        reason: 'network_failure',
        disclosure: 'Network unavailable; using offline verified explanation cleanly.',
        result: localResult,
      };
    }
  }

  ns.coach = {
    VALID_LEVELS,
    VALID_DETAIL,
    createExplanationCache,
    extractDetailedPositionalFeatures,
    detectPVMotifs,
    explainMove,
    explainPosition,
    compareCandidates,
    createCoachQuestion,
    evaluateCoachAnswer,
    buildGameReviewPlan,
    buildSanitizedLLMPacket,
    enhanceExplanationWithLLM,
  };
})(typeof window !== 'undefined' ? window : globalThis);
