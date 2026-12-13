// =============================================================================
// src/training/blind-mode.js — Blindfold & Visualization Training Module
// =============================================================================
// Exposed on window.__chessio.blind.
// Reuses window.__chessio.chess for FEN parsing, legal move generation, and SAN.
// Zero external dependencies, 100% offline.
//
// Capabilities:
//   - Board visibility masking (hide all pieces / opponent pieces / own pieces,
//     optional coordinate hiding & arrow suppression)
//   - Coordinate recognition drills (click named square in current orientation)
//   - Position recall drills (identify hidden piece on a square or locate a piece)
//   - Visualization drills (mentally trace 1-2 legal SAN moves and click target)
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  const FILES = 'abcdefgh';
  const PIECE_NAMES = {
    p: 'Pawn',
    n: 'Knight',
    b: 'Bishop',
    r: 'Rook',
    q: 'Queen',
    k: 'King',
  };

  function coordsToSq(r, c) {
    return FILES[c] + String(8 - r);
  }

  function pieceLabel(piece) {
    if (!piece) return 'Empty';
    const color = piece === piece.toUpperCase() ? 'White' : 'Black';
    const name = PIECE_NAMES[piece.toLowerCase()] || 'Piece';
    return `${color} ${name}`;
  }

  /**
   * Determine whether a piece on the mini-board should be visually hidden
   * given Blind Mode settings and resolved playerColor ('white' | 'black').
   */
  function shouldHidePiece(pieceChar, settings, playerColor = 'white') {
    if (!pieceChar || !settings || !settings.blindMode) return false;
    const preset = settings.blindPreset || 'hide_all';
    if (preset === 'hide_all') return true;
    const pieceColor = pieceChar === pieceChar.toUpperCase() ? 'white' : 'black';
    if (preset === 'hide_opponent') return pieceColor !== playerColor;
    if (preset === 'hide_own') return pieceColor === playerColor;
    return false;
  }

  /**
   * Square light/dark parity helper ('light' | 'dark') matching chess rules (a1 is dark).
   */
  function getSquareColor(sq) {
    if (!sq || sq.length < 2) return null;
    const f = FILES.indexOf(sq[0]);
    const r = parseInt(sq[1], 10);
    if (f < 0 || Number.isNaN(r)) return null;
    return (f + 1 + r) % 2 === 0 ? 'dark' : 'light';
  }

  /**
   * Generate a Coordinate Training drill ("Click square e5").
   */
  function generateCoordinateDrill(rng = Math.random) {
    const file = FILES[Math.floor(rng() * 8) % 8];
    const rank = 1 + (Math.floor(rng() * 8) % 8);
    const targetSq = `${file}${rank}`;
    const color = getSquareColor(targetSq);
    return {
      kind: 'coordinate',
      targetSq,
      squareColor: color,
      prompt: `Coordinate Drill: Click square ${targetSq}`,
    };
  }

  function evaluateCoordinateClick(drill, clickedSq) {
    if (!drill || drill.kind !== 'coordinate' || !clickedSq) return null;
    const norm = String(clickedSq).trim().toLowerCase();
    const correct = norm === drill.targetSq;
    return {
      correct,
      targetSq: drill.targetSq,
      clickedSq: norm,
      feedback: correct
        ? `Correct! ${drill.targetSq} is a ${drill.squareColor} square.`
        : `Missed (${norm}). Target ${drill.targetSq} is on the ${drill.targetSq[0]}-file, rank ${drill.targetSq[1]} (${drill.squareColor}).`,
    };
  }

  /**
   * Generate a Position Recall drill from the current position FEN.
   * Alternates between:
   *   - 'find_piece': "Click the square where White Queen stands" (when a non-pawn exists)
   *   - 'identify_square': "Which piece occupies d5?" (multiple choice options)
   */
  function generateRecallDrill(fen, rng = Math.random) {
    const chess = ns.chess;
    const state = chess && fen ? chess.parseFEN(fen) : null;
    if (!state) return null;

    const occupied = [];
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const p = state.board[r][c];
        if (p) occupied.push({ sq: coordsToSq(r, c), piece: p, label: pieceLabel(p) });
      }
    }
    if (occupied.length === 0) return null;

    // Group non-ambiguous pieces (where only 1 piece of that exact color+type exists on board, like K, Q, or single R/B/N)
    const labelCounts = {};
    for (const o of occupied) {
      labelCounts[o.label] = (labelCounts[o.label] || 0) + 1;
    }
    const uniquePieces = occupied.filter((o) => labelCounts[o.label] === 1 && o.piece.toLowerCase() !== 'p');

    // Prefer click-square recall when a unique piece exists and ~50% roll
    if (uniquePieces.length > 0 && rng() < 0.5) {
      const target = uniquePieces[Math.floor(rng() * uniquePieces.length) % uniquePieces.length];
      return {
        kind: 'recall',
        subKind: 'find_piece',
        fen,
        targetSq: target.sq,
        targetPiece: target.piece,
        targetLabel: target.label,
        prompt: `Position Recall: Click where ${target.label} is hidden`,
      };
    }

    // Multiple-choice: identify piece (or empty) on a chosen square
    const useOccupied = rng() < 0.78 || occupied.length === 64;
    let targetSq;
    let correctLabel;
    if (useOccupied) {
      const picked = occupied[Math.floor(rng() * occupied.length) % occupied.length];
      targetSq = picked.sq;
      correctLabel = picked.label;
    } else {
      const emptySquares = [];
      for (let r = 0; r < 8; r++) {
        for (let c = 0; c < 8; c++) {
          if (!state.board[r][c]) emptySquares.push(coordsToSq(r, c));
        }
      }
      targetSq = emptySquares[Math.floor(rng() * emptySquares.length) % emptySquares.length];
      correctLabel = 'Empty';
    }

    const poolLabels = Array.from(new Set(['Empty', ...occupied.map((o) => o.label)]));
    const distractors = poolLabels.filter((l) => l !== correctLabel);
    const choices = [correctLabel];
    while (choices.length < 4 && distractors.length > 0) {
      const idx = Math.floor(rng() * distractors.length) % distractors.length;
      choices.push(distractors.splice(idx, 1)[0]);
    }
    // Deterministic shuffle of choices
    for (let i = choices.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1)) % (i + 1);
      const tmp = choices[i];
      choices[i] = choices[j];
      choices[j] = tmp;
    }

    return {
      kind: 'recall',
      subKind: 'identify_square',
      fen,
      targetSq,
      correctLabel,
      choices,
      prompt: `Position Recall: What is on square ${targetSq}?`,
    };
  }

  function evaluateRecallAnswer(drill, answer) {
    if (!drill || drill.kind !== 'recall' || answer == null) return null;
    if (drill.subKind === 'find_piece') {
      const norm = String(answer).trim().toLowerCase();
      const correct = norm === drill.targetSq;
      return {
        correct,
        targetSq: drill.targetSq,
        feedback: correct
          ? `Exact recall! ${drill.targetLabel} is on ${drill.targetSq}.`
          : `Not on ${norm}. ${drill.targetLabel} is on ${drill.targetSq}.`,
      };
    }

    const correct = String(answer) === drill.correctLabel;
    return {
      correct,
      targetSq: drill.targetSq,
      feedback: correct
        ? `Correct! ${drill.targetSq} holds ${drill.correctLabel}.`
        : `Incorrect (${answer}). ${drill.targetSq} actually holds ${drill.correctLabel}.`,
    };
  }

  /**
   * Generate a Blindfold Move Visualization drill from the given position.
   * Advances 2 legal halfmoves and asks user to click the final destination square
   * of the last moved piece without seeing the updated board.
   */
  function generateVisualizationDrill(fen, plies = 2, rng = Math.random) {
    const chess = ns.chess;
    const startState = chess && fen ? chess.parseFEN(fen) : null;
    if (!startState) return null;

    let curState = startState;
    const movesSan = [];
    let lastMove = null;
    const stepCount = Math.max(1, Math.min(3, plies));

    for (let i = 0; i < stepCount; i++) {
      const legal = chess.generateLegalMoves(curState);
      if (legal.length === 0) break;
      // Prefer non-trivial moves (captures / checks / central / knight / bishop / pawn) for clarity
      const picked = legal[Math.floor(rng() * legal.length) % legal.length];
      const res = chess.makeMove(curState, picked.uci);
      if (!res) break;
      const moveNum = i === 0
        ? (curState.turn === 'w' ? `${curState.fullmove}. ` : `${curState.fullmove}... `)
        : (curState.turn === 'w' ? `${curState.fullmove}. ` : '');
      movesSan.push(`${moveNum}${res.san}`);
      lastMove = res.move;
      curState = res.state;
    }

    if (!lastMove || movesSan.length === 0) return null;

    const moverLabel = pieceLabel(lastMove.piece);
    return {
      kind: 'visualize',
      fen,
      sequenceText: movesSan.join('  '),
      targetSq: lastMove.to,
      fromSq: lastMove.from,
      moverLabel,
      finalFen: chess.generateFEN(curState),
      prompt: `Visualize: ${movesSan.join('  ')} — Click landing square of last move`,
    };
  }

  function evaluateVisualizationClick(drill, clickedSq) {
    if (!drill || drill.kind !== 'visualize' || !clickedSq) return null;
    const norm = String(clickedSq).trim().toLowerCase();
    const correct = norm === drill.targetSq;
    return {
      correct,
      targetSq: drill.targetSq,
      feedback: correct
        ? `Great visualization! ${drill.moverLabel} lands on ${drill.targetSq} after "${drill.sequenceText}".`
        : `Not ${norm}. After "${drill.sequenceText}", ${drill.moverLabel} lands on ${drill.targetSq}.`,
    };
  }

  ns.blind = {
    shouldHidePiece,
    getSquareColor,
    generateCoordinateDrill,
    evaluateCoordinateClick,
    generateRecallDrill,
    evaluateRecallAnswer,
    generateVisualizationDrill,
    evaluateVisualizationClick,
  };
})(typeof window !== 'undefined' ? window : globalThis);
