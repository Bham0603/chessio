// =============================================================================
// src/engine/suggestion-mode.js — Suggestion Mode & Move Explanation Layer
// =============================================================================
// Exposed on window.__chessio.suggestions.
// Reuses existing Stockfish MultiPV lines, window.__chessio.chess, and
// window.__chessio.threats to present selectable candidate variations, factual
// positional/tactical move explanations, and an optional best-move learning quiz.
// Zero external APIs or dependencies; works completely offline.
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  const PIECE_NAMES = {
    p: 'Pawn',
    n: 'Knight',
    b: 'Bishop',
    r: 'Rook',
    q: 'Queen',
    k: 'King',
  };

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

  function formatWhiteEval(score) {
    if (!score || typeof score.value !== 'number') return '0.0';
    if (score.type === 'mate') {
      return `${score.value >= 0 ? '+' : '-'}M${Math.abs(score.value)}`;
    }
    const p = score.value / 100;
    return `${p >= 0 ? '+' : ''}${p.toFixed(1)}`;
  }

  function isNeuralSource(src) {
    return src === 'chessio-neural' || src === 'chessio-neural-v1' || src === 'chessio-neural-v2c';
  }

  function neuralLabelForSource(src) {
    if (src === 'chessio-neural-v2c') return 'Chessio Neural V2-C';
    if (src === 'chessio-neural-v1') return 'Chessio Neural V1';
    if (src === 'chessio-neural') return 'Chessio Neural';
    if (src === 'human') return 'Human Mode';
    return 'Stockfish';
  }

  function classifyCandidate(rankIndex, cpDelta, moveScore, bestScore, engineSource = 'stockfish') {
    if (rankIndex === 0) {
      return {
        tag: 'Best',
        tone: 'best',
        deltaText: isNeuralSource(engineSource)
          ? 'Top Neural Choice'
          : (engineSource === 'human' ? 'Top Simulation Choice' : 'Top Engine Choice'),
      };
    }
    if (bestScore && bestScore.type === 'mate' && bestScore.value > 0 && (!moveScore || moveScore.type !== 'mate')) {
      return { tag: 'Misses Mate', tone: 'blunder', deltaText: 'Misses forced mate' };
    }
    if (cpDelta <= 18) {
      return { tag: 'Equal', tone: 'strong', deltaText: `−${(cpDelta / 100).toFixed(2)} vs best` };
    }
    if (cpDelta <= 55) {
      return { tag: 'Playable', tone: 'good', deltaText: `−${(cpDelta / 100).toFixed(2)} vs best` };
    }
    if (cpDelta <= 130) {
      return { tag: 'Inaccuracy', tone: 'warn', deltaText: `−${(cpDelta / 100).toFixed(2)} vs best` };
    }
    if (cpDelta <= 300) {
      return { tag: 'Mistake', tone: 'warn', deltaText: `−${(cpDelta / 100).toFixed(2)} vs best` };
    }
    return { tag: 'Blunder', tone: 'blunder', deltaText: `−${(cpDelta / 100).toFixed(2)} vs best` };
  }

  /**
   * Count how many board squares a piece attacks from `(r, c)`.
   */
  function countPieceScope(board, r, c) {
    const piece = board[r][c];
    if (!piece) return 0;
    const t = piece.toLowerCase();
    const isW = piece === piece.toUpperCase();
    let count = 0;

    if (t === 'n') {
      const ds = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
      for (const [dr, dc] of ds) {
        const nr = r + dr, nc = c + dc;
        if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) count++;
      }
      return count;
    }

    if (t === 'p') {
      const dir = isW ? -1 : 1;
      for (const dc of [-1, 1]) {
        if (r + dir >= 0 && r + dir < 8 && c + dc >= 0 && c + dc < 8) count++;
      }
      return count;
    }

    const dirs = t === 'b'
      ? [[-1, -1], [-1, 1], [1, -1], [1, 1]]
      : t === 'r'
        ? [[-1, 0], [1, 0], [0, -1], [0, 1]]
        : [[-1, -1], [-1, 1], [1, -1], [1, 1], [-1, 0], [1, 0], [0, -1], [0, 1]];

    const maxStep = t === 'k' ? 1 : 7;
    for (const [dr, dc] of dirs) {
      let nr = r + dr, nc = c + dc, steps = 0;
      while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8 && steps < maxStep) {
        count++;
        if (board[nr][nc]) break;
        nr += dr;
        nc += dc;
        steps++;
      }
    }
    return count;
  }

  /**
   * Generate strictly position-verified factual explanation for a candidate move.
   */
  function explainCandidateMove(fen, candidate, bestCandidate, rankIndex, baseThreatReport) {
    const chess = ns.chess;
    const threatsApi = ns.threats;
    const reasons = [];
    const weaknesses = [];

    if (!chess) {
      return { reasons, weaknesses, summary: 'Board analysis module unavailable.' };
    }

    const state = chess.parseFEN(fen);
    if (!state) {
      return { reasons, weaknesses, summary: 'Invalid board position.' };
    }

    const moved = chess.makeMove(state, candidate.uci);
    if (!moved) {
      return { reasons, weaknesses, summary: 'Candidate move is not legal for this position.' };
    }

    const { move, san, state: after } = moved;
    const moverColor = state.turn;
    const enemyColor = moverColor === 'w' ? 'b' : 'w';
    const pieceType = move.piece.toLowerCase();
    const pieceName = PIECE_NAMES[pieceType] || 'Piece';
    const wasInCheck = chess.isInCheck(state.board, moverColor);

    // 1. Check / Checkmate
    if (chess.isCheckmate(after)) {
      reasons.push(`Delivers immediate checkmate with ${san}.`);
    } else if (chess.isInCheck(after.board, enemyColor)) {
      reasons.push(`Gives check, forcing ${enemyColor === 'w' ? 'White' : 'Black'} to respond immediately.`);
    }

    // 2. Capture & Material evaluation
    if (move.captured) {
      const capName = PIECE_NAMES[move.captured.toLowerCase()] || 'piece';
      const capGain = threatsApi ? threatsApi.seeCaptureGain(state.board, move.tr, move.tc, moverColor) : 0;
      if (capGain >= 90) {
        reasons.push(`Wins material by capturing ${capName} on ${move.to} (+${(capGain / 100).toFixed(1)} pawns net).`);
      } else if (capGain >= -20) {
        reasons.push(`Captures ${capName} on ${move.to} on favorable or equal terms.`);
      } else if (candidate.cpDelta <= 25) {
        reasons.push(`Sacrifices material capturing ${capName} on ${move.to} for positional/tactical compensation.`);
      } else {
        weaknesses.push(`Capturing on ${move.to} loses material after recapture.`);
      }
    }

    // 3. Promotion
    if (move.promo) {
      reasons.push(`Promotes pawn to a ${PIECE_NAMES[move.promo] || 'Queen'} on ${move.to}.`);
    }

    // 4. King safety / Castling
    if (move.isCastle === 'K' || move.isCastle === 'Q') {
      reasons.push(`Castles ${move.isCastle === 'K' ? 'kingside' : 'queenside'} to safeguard the king and activate the rook.`);
    } else if (wasInCheck) {
      reasons.push('Resolves the immediate check against your king.');
    }

    // 5. Threat creation & destination safety via Threat Detection module
    let nextReport = null;
    if (threatsApi) {
      nextReport = threatsApi.analyzePosition(moved.fen, { maxThreats: 16 });
      if (nextReport && nextReport.valid) {
        const created = nextReport.threats.filter(
          (t) =>
            t.attackingSide === (moverColor === 'w' ? 'white' : 'black') &&
            (t.type === 'mate_threat' || t.type === 'fork' || t.type === 'pin' || t.type === 'skewer' || t.type === 'hanging_piece') &&
            (t.attackerSquare === move.to || t.squares.includes(move.to))
        );

        const topCreated = created[0];
        if (topCreated && !chess.isCheckmate(after)) {
          if (topCreated.type === 'mate_threat') {
            reasons.push(`Creates an immediate mating threat (${topCreated.explanation}).`);
          } else if (topCreated.type === 'fork') {
            reasons.push(`Sets up a double attack / fork (${topCreated.explanation}).`);
          } else if (topCreated.type === 'pin') {
            reasons.push(`Creates a pin against the opponent (${topCreated.targetSquare}).`);
          } else if (topCreated.type === 'skewer') {
            reasons.push(`Creates a skewer along the open line through ${topCreated.targetSquare}.`);
          } else if (topCreated.type === 'hanging_piece') {
            reasons.push(`Directly attacks an undefended/vulnerable ${PIECE_NAMES[(topCreated.targetPiece || 'p').toLowerCase()] || 'piece'} on ${topCreated.targetSquare}.`);
          }
        }

        // Weakness check on destination square
        const destInfo = nextReport.squareMap[move.to];
        if (destInfo && destInfo.isHanging && !chess.isInCheck(after.board, enemyColor)) {
          if (candidate.cpDelta <= 25 && rankIndex === 0) {
            reasons.push(`Tactical sacrifice leaving ${pieceName} en prise on ${move.to} backed by strong follow-up.`);
          } else if (candidate.cpDelta >= 60) {
            weaknesses.push(`Leaves the ${pieceName} vulnerable on ${move.to} (see loss ~${(destInfo.seeLossForOwner / 100).toFixed(1)}p).`);
          }
        }
      }
    }

    // 6. Central control, piece development, and mobility change
    const isCenterTarget = move.tr >= 3 && move.tr <= 4 && move.tc >= 2 && move.tc <= 5;
    if (isCenterTarget && (pieceType === 'p' || pieceType === 'n' || pieceType === 'b')) {
      reasons.push(`Contests central space and controls key squares around ${move.to}.`);
    }

    const backRow = moverColor === 'w' ? 7 : 0;
    if ((pieceType === 'n' || pieceType === 'b') && move.fr === backRow && move.tr !== backRow) {
      reasons.push(`Develops the ${pieceName.toLowerCase()} into active play.`);
    } else if (pieceType !== 'p' && pieceType !== 'k') {
      const scopeBefore = countPieceScope(state.board, move.fr, move.fc);
      const scopeAfter = countPieceScope(after.board, move.tr, move.tc);
      if (scopeAfter - scopeBefore >= 3) {
        reasons.push(`Improves ${pieceName.toLowerCase()} activity (reaches ${scopeAfter} squares vs ${scopeBefore}).`);
      }
    }

    // 7. Structural weaknesses (doubled pawn, broken castled king pawn shelter)
    if (pieceType === 'p' && move.captured) {
      const ownPawn = moverColor === 'w' ? 'P' : 'p';
      let filePawns = 0;
      for (let r = 0; r < 8; r++) {
        if (after.board[r][move.tc] === ownPawn) filePawns++;
      }
      if (filePawns >= 2) {
        weaknesses.push(`Introduces doubled pawns on the ${move.to[0]}-file.`);
      }
    }

    if (pieceType === 'p') {
      const ownKingPos = (() => {
        const kc = moverColor === 'w' ? 'K' : 'k';
        for (let r = 0; r < 8; r++) {
          for (let c = 0; c < 8; c++) {
            if (state.board[r][c] === kc) return [r, c];
          }
        }
        return null;
      })();
      if (ownKingPos && (ownKingPos[1] >= 6 || ownKingPos[1] <= 2)) {
        if (Math.abs(move.fc - ownKingPos[1]) <= 1 && Math.abs(move.fr - ownKingPos[0]) <= 2) {
          weaknesses.push(`Advances a shield pawn near your castled king on ${move.to}.`);
        }
      }
    }

    // 8. Check whether alternative misses addressing an active critical threat on board
    if (rankIndex > 0 && baseThreatReport && nextReport) {
      const enemySide = moverColor === 'w' ? 'black' : 'white';
      const hadCritical = baseThreatReport.threats.some((t) => t.severity === 'critical' && t.attackingSide === enemySide);
      const stillCritical = nextReport.threats.some((t) => t.severity === 'critical' && t.attackingSide === enemySide);
      if (hadCritical && stillCritical) {
        weaknesses.push('Leaves an opponent critical threat unresolved.');
      }
    }

    const srcLabel = candidate && isNeuralSource(candidate.engineSource)
      ? neuralLabelForSource(candidate.engineSource)
      : (candidate && candidate.engineSource === 'stockfish' ? 'Stockfish' : 'engine');

    // 9. Comparison against Rank 1 recommendation
    if (rankIndex > 0 && bestCandidate) {
      if (candidate.cpDelta <= 20) {
        reasons.push(`Strong practical alternative to ${bestCandidate.san} (eval diff ~${(candidate.cpDelta / 100).toFixed(2)}).`);
      } else {
        weaknesses.push(`Inferior to ${bestCandidate.san} by ~${(candidate.cpDelta / 100).toFixed(2)} pawns.`);
      }
    } else if (reasons.length === 0) {
      reasons.push(`Highest ${srcLabel}-evaluated move (${candidate.evalText}) in this position.`);
    }

    const summaryParts = [...reasons.slice(0, 2), ...weaknesses.slice(0, 2)];
    const summary = summaryParts.join(' ');
    return { reasons, weaknesses, summary };
  }

  /**
   * Build validated, annotated candidate suggestions from active engine MultiPV/ranked lines.
   */
  function buildSuggestions(fen, engineLines, options = {}) {
    const chess = ns.chess;
    const threatsApi = ns.threats;
    const firstLineSource = Array.isArray(engineLines) && engineLines[0] ? (engineLines[0].engineSource || engineLines[0].source) : null;
    const engineSource = options.engineSource || (isNeuralSource(firstLineSource) ? firstLineSource : 'stockfish');
    const engineLabel = neuralLabelForSource(engineSource);
    const modelVersion = options.modelVersion || null;
    const modelHash = options.modelHash || null;
    const requestId = options.requestId ?? null;
    const policyHints = Array.isArray(options.policyHints) ? options.policyHints.slice() : [];

    if (!chess || !fen) {
      return { fen: fen || '', valid: false, engineSource, engineLabel, modelVersion, modelHash, requestId, bestUci: null, bestSan: null, candidates: [], policyHints };
    }
    const state = chess.parseFEN(fen);
    if (!state) {
      return { fen, valid: false, engineSource, engineLabel, modelVersion, modelHash, requestId, bestUci: null, bestSan: null, candidates: [], policyHints };
    }

    const legalMoves = chess.generateLegalMoves(state);
    if (legalMoves.length === 0) {
      return { fen, valid: true, terminal: true, engineSource, engineLabel, modelVersion, modelHash, requestId, bestUci: null, bestSan: null, candidates: [], policyHints: [] };
    }

    const baseThreatReport = threatsApi ? threatsApi.analyzePosition(fen, { maxThreats: 16 }) : null;
    const rawList = Array.isArray(engineLines) ? engineLines : [];
    const dedup = new Map();
    const isNeuralReq = isNeuralSource(engineSource);

    for (const line of rawList) {
      if (!line || !Array.isArray(line.pv) || line.pv.length === 0) continue;
      const lineSrc = line.engineSource || line.source || null;
      if (isNeuralReq && lineSrc && !isNeuralSource(lineSrc)) continue;
      if (engineSource === 'stockfish' && isNeuralSource(lineSrc)) continue;
      const uci = String(line.pv[0]).trim().toLowerCase();
      if (!legalMoves.some((m) => m.uci === uci)) continue;
      if (!dedup.has(uci)) {
        const sanList = chess.pvToSAN(fen, line.pv.slice(0, 5));
        const moverCP = scoreToMoverCP(line.score, state.turn);
        dedup.set(uci, {
          uci,
          san: sanList[0] || chess.moveToSAN(state, uci),
          pvUci: line.pv.slice(),
          pvSan: sanList,
          score: line.score || { type: 'cp', value: 0 },
          evalText: formatWhiteEval(line.score),
          moverCP,
          depth: line.depth ?? null,
          quiescenceDepth: line.quiescenceDepth ?? null,
          wdlStm: line.wdlStm || null,
          wdlWhite: line.wdlWhite || null,
          evalStmCp: line.evalStmCp ?? null,
          evalWhiteCp: line.evalWhiteCp ?? null,
          engineSource,
        });
      }
    }

    const sorted = Array.from(dedup.values()).sort((a, b) => b.moverCP - a.moverCP);
    if (sorted.length === 0) {
      return { fen, valid: true, terminal: false, engineSource, engineLabel, modelVersion, modelHash, requestId, bestUci: null, bestSan: null, candidates: [], policyHints };
    }

    const maxCandidates = typeof options.maxCandidates === 'number' ? options.maxCandidates : 5;
    const sliced = sorted.slice(0, maxCandidates);
    const best = sliced[0];

    const candidates = sliced.map((cand, idx) => {
      const cpDelta = idx === 0 ? 0 : Math.max(0, best.moverCP - cand.moverCP);
      const cls = classifyCandidate(idx, cpDelta, cand.score, best.score, engineSource);
      const withDelta = { ...cand, rank: idx + 1, isBest: idx === 0, cpDelta, engineSource, ...cls };
      withDelta.explanation = explainCandidateMove(fen, withDelta, best, idx, baseThreatReport);
      return withDelta;
    });

    return {
      fen,
      valid: true,
      terminal: false,
      engineSource,
      engineLabel,
      modelVersion,
      modelHash,
      requestId,
      bestUci: best.uci,
      bestSan: best.san,
      candidates,
      policyHints,
    };
  }

  /**
   * Learning mode helper: compare user's selected candidate against best engine move.
   */
  function evaluateQuizGuess(suggestionsData, guessedUci) {
    if (!suggestionsData || !Array.isArray(suggestionsData.candidates) || suggestionsData.candidates.length === 0) {
      return null;
    }
    const normGuess = String(guessedUci || '').trim().toLowerCase();
    const matched = suggestionsData.candidates.find((c) => c.uci === normGuess);
    const best = suggestionsData.candidates[0];
    const srcLabel = isNeuralSource(suggestionsData.engineSource)
      ? neuralLabelForSource(suggestionsData.engineSource)
      : (suggestionsData.engineSource === 'human' ? 'Human Mode' : 'Stockfish');

    if (!matched) {
      return {
        isBest: false,
        matchedRank: null,
        guessedUci: normGuess,
        guessedSan: normGuess,
        bestUci: best.uci,
        bestSan: best.san,
        cpDelta: null,
        engineSource: suggestionsData.engineSource || 'stockfish',
        verdict: 'Outside Top Lines',
        feedback: `Not among ${srcLabel}'s top candidate lines. Best choice is ${best.san} (${best.evalText}). ${best.explanation?.summary || ''}`,
      };
    }

    const isBest = matched.rank === 1;
    return {
      isBest,
      matchedRank: matched.rank,
      guessedUci: matched.uci,
      guessedSan: matched.san,
      bestUci: best.uci,
      bestSan: best.san,
      cpDelta: matched.cpDelta,
      engineSource: suggestionsData.engineSource || 'stockfish',
      verdict: isBest ? 'Exact Match!' : `${matched.tag} (#${matched.rank})`,
      feedback: isBest
        ? `Strong find! ${best.san} is ${srcLabel}'s top move (${best.evalText}). ${best.explanation?.summary || ''}`
        : `You chose ${matched.san} (${matched.evalText}, ${matched.deltaText}). ${srcLabel} prefers ${best.san} (${best.evalText}). ${matched.explanation?.summary || ''}`,
    };
  }

  ns.suggestions = {
    scoreToMoverCP,
    classifyCandidate,
    explainCandidateMove,
    buildSuggestions,
    evaluateQuizGuess,
  };
})(typeof window !== 'undefined' ? window : globalThis);
