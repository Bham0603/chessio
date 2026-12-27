/**
 * src/experimental/chess-eval-fast.js
 *
 * Pure-JS, sub-2ms static + 1-ply SEE quiescence evaluator and feature extractor
 * built strictly on unmodified production window.__chessio.chess and .threats.
 * Used by Phase 2 Stage-1 Candidate Generation and Stage-2 Continuous Elo Scoring.
 */
(function (root) {
  'use strict';

  const ns = root.__chessio || (typeof window !== 'undefined' && window.__chessio);
  const exp = root.__chessioExp || (root.__chessioExp = {});
  if (typeof window !== 'undefined') window.__chessioExp = exp;

  const PIECE_VAL = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };

  // Midgame / Endgame PeSTO-inspired Piece-Square Tables (White orientation: r=0 is rank 8, r=7 is rank 1)
  const MG_PST = {
    p: [
      [0, 0, 0, 0, 0, 0, 0, 0],
      [98, 134, 61, 95, 68, 126, 34, -11],
      [-6, 7, 26, 31, 65, 56, 25, -20],
      [-14, 13, 6, 21, 23, 12, 17, -23],
      [-27, -2, -5, 12, 17, 6, 10, -25],
      [-26, -4, -4, -10, 3, 3, 33, -12],
      [-35, -1, -20, -23, -15, 24, 38, -22],
      [0, 0, 0, 0, 0, 0, 0, 0],
    ],
    n: [
      [-167, -89, -34, -49, 61, -97, -15, -107],
      [-73, -41, 72, 36, 23, 62, 7, -17],
      [-47, 60, 37, 65, 84, 129, 73, 44],
      [-9, 17, 19, 53, 37, 69, 18, 22],
      [-13, 4, 16, 13, 28, 19, 21, -8],
      [-23, -9, 12, 10, 19, 17, 25, -16],
      [-29, -53, -12, -3, -1, 18, -14, -19],
      [-105, -21, -58, -33, -17, -28, -19, -23],
    ],
    b: [
      [-29, 4, -82, -37, -25, -42, 7, -8],
      [-26, 16, -18, -13, 30, 59, 18, -47],
      [-16, 37, 43, 40, 35, 50, 37, -2],
      [-4, 5, 19, 50, 37, 37, 7, -2],
      [-6, 13, 13, 26, 34, 12, 10, 4],
      [0, 15, 15, 15, 14, 27, 18, 10],
      [4, 15, 16, 0, 7, 21, 33, 1],
      [-33, -3, -14, -21, -13, -12, -39, -21],
    ],
    r: [
      [32, 42, 32, 51, 63, 9, 31, 43],
      [27, 32, 58, 62, 80, 67, 26, 44],
      [-5, 19, 26, 36, 17, 45, 61, 16],
      [-24, -11, 7, 26, 24, 35, -8, -20],
      [-36, -26, -12, -1, 9, -7, 6, -23],
      [-45, -25, -16, -17, 3, 0, -5, -33],
      [-44, -16, -20, -9, -1, 11, -6, -71],
      [-19, -13, 1, 17, 16, 7, -37, -26],
    ],
    q: [
      [-28, 0, 29, 12, 59, 44, 43, 45],
      [-24, -39, -5, 1, -16, 57, 28, 54],
      [-13, -17, 7, 8, 29, 56, 47, 57],
      [-27, -27, -16, -16, -1, 17, -2, 1],
      [-9, -26, -9, -10, -2, -4, 3, -3],
      [-14, 2, -11, -2, -5, 2, 14, 5],
      [-35, -8, 11, 2, 8, 15, -3, 1],
      [-1, -18, -9, 10, -15, -25, -31, -50],
    ],
    k: [
      [-65, 23, 16, -15, -56, -34, 2, 13],
      [29, -1, -20, -7, -8, -4, -38, -29],
      [-9, 24, 2, -16, -20, 6, 22, -22],
      [-17, -20, -12, -27, -30, -25, -14, -36],
      [-49, -1, -27, -39, -46, -44, -33, -51],
      [-14, -14, -22, -46, -44, -30, -15, -27],
      [1, 7, -8, -64, -43, -16, 9, 8],
      [-15, 36, 12, -54, 8, -28, 24, 14],
    ],
  };

  const EG_PST = {
    p: [
      [0, 0, 0, 0, 0, 0, 0, 0],
      [178, 173, 158, 134, 147, 132, 165, 187],
      [94, 100, 85, 67, 56, 53, 82, 84],
      [32, 24, 13, 5, -2, 4, 17, 17],
      [13, 9, -3, -7, -7, -8, 3, -1],
      [4, 7, -6, 1, 0, -5, -1, -8],
      [13, 8, 8, 10, 13, 0, 2, -7],
      [0, 0, 0, 0, 0, 0, 0, 0],
    ],
    n: [
      [-58, -38, -13, -28, -31, -27, -63, -99],
      [-25, -8, -25, -2, -9, -25, -24, -52],
      [-24, -20, 10, 9, -1, -9, -19, -41],
      [-17, 3, 22, 22, 22, 11, 8, -18],
      [-18, -6, 16, 25, 16, 17, 4, -18],
      [-23, -3, -1, 15, 10, -3, -20, -22],
      [-42, -20, -10, -5, -2, -20, -23, -44],
      [-29, -51, -23, -15, -22, -18, -50, -64],
    ],
    b: [
      [-14, -21, -11, -8, -7, -9, -17, -24],
      [-8, -4, 7, -12, -3, -13, -4, -14],
      [2, -8, 0, -1, -2, 6, 0, 4],
      [-3, 9, 12, 9, 14, 10, 3, 2],
      [-6, 3, 13, 19, 7, 10, -3, -9],
      [-12, -3, 8, 10, 13, 3, -7, -15],
      [-14, -18, -7, -1, 4, -9, -15, -27],
      [-23, -9, -23, -5, -9, -16, -5, -17],
    ],
    r: [
      [13, 10, 18, 15, 12, 12, 8, 5],
      [11, 13, 13, 11, -3, 3, 8, 3],
      [7, 7, 7, 5, 4, -3, -5, -3],
      [4, 3, 13, 1, 2, 1, -1, 2],
      [3, 5, 8, 4, -5, -6, -8, -11],
      [-4, 0, -5, -1, -7, -12, -8, -16],
      [-6, -6, 0, 2, -9, -9, -11, -3],
      [-9, 2, 3, -1, -5, -13, 4, -20],
    ],
    q: [
      [-9, 22, 22, 27, 27, 19, 10, 20],
      [-17, 20, 32, 41, 58, 25, 30, 0],
      [-20, 6, 9, 49, 47, 35, 19, 9],
      [3, 22, 24, 45, 57, 40, 57, 36],
      [-18, 28, 19, 47, 31, 34, 39, 23],
      [-16, -27, 15, 6, 9, 17, 10, 5],
      [-22, -23, -30, -16, -16, -23, -36, -32],
      [-33, -28, -22, -43, -5, -32, -20, -41],
    ],
    k: [
      [-74, -35, -18, -18, -11, 15, 4, -17],
      [-12, 17, 14, 17, 17, 38, 23, 11],
      [10, 17, 23, 15, 20, 45, 44, 13],
      [-8, 22, 24, 27, 26, 33, 26, 3],
      [-18, -4, 21, 24, 27, 23, 9, -11],
      [-19, -3, 11, 21, 23, 16, 7, -9],
      [-27, -11, 4, 13, 14, 4, -5, -17],
      [-53, -34, -21, -11, -28, -14, -24, -43],
    ],
  };

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function isWhitePiece(p) {
    return p >= 'A' && p <= 'Z';
  }

  function pieceColor(p) {
    return isWhitePiece(p) ? 'w' : 'b';
  }

  function findKing(board, color) {
    const k = color === 'w' ? 'K' : 'k';
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (board[r][c] === k) return [r, c];
      }
    }
    return null;
  }

  function countNonKingMaterial(board) {
    let w = 0;
    let b = 0;
    let wPawns = 0;
    let bPawns = 0;
    let wQueens = 0;
    let bQueens = 0;
    let wBishops = 0;
    let bBishops = 0;
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const p = board[r][c];
        if (!p) continue;
        const l = p.toLowerCase();
        if (l === 'k') continue;
        const isW = isWhitePiece(p);
        if (l === 'p') {
          if (isW) wPawns++; else bPawns++;
        } else {
          const pts = l === 'q' ? 9 : l === 'r' ? 5 : 3;
          if (isW) {
            w += pts;
            if (l === 'q') wQueens++;
            if (l === 'b') wBishops++;
          } else {
            b += pts;
            if (l === 'q') bQueens++;
            if (l === 'b') bBishops++;
          }
        }
      }
    }
    return { w, b, total: w + b, wPawns, bPawns, wQueens, bQueens, wBishops, bBishops };
  }

  function detectContinuousPhase(board, fullmoveNumber) {
    const mat = countNonKingMaterial(board);
    // Max starting non-king piece points = 62 (2Q=18, 4R=20, 4B=12, 4N=12).
    const egBlend = clamp((28 - Math.min(28, mat.total)) / 20, 0, 1);
    const plyApprox = (Math.max(1, fullmoveNumber || 1) - 1) * 2;
    let phaseName = 'middlegame';
    if (mat.total <= 26) phaseName = 'endgame';
    else if (plyApprox <= 15 && mat.total >= 50) phaseName = 'opening';
    return { egBlend, phaseName, mat };
  }

  function staticEvalBoard(board, turn, egBlendOpt) {
    let mgW = 0;
    let egW = 0;
    let wB = 0;
    let bB = 0;
    let nonKing = 0;
    const wPawnFiles = [0, 0, 0, 0, 0, 0, 0, 0];
    const bPawnFiles = [0, 0, 0, 0, 0, 0, 0, 0];
    const wPawnMaxRank = [-1, -1, -1, -1, -1, -1, -1, -1]; // highest rank (smallest r)
    const bPawnMinRank = [99, 99, 99, 99, 99, 99, 99, 99]; // lowest r -> biggest 7-r advance, actually largest r

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const p = board[r][c];
        if (!p) continue;
        const isW = isWhitePiece(p);
        const l = p.toLowerCase();
        const val = PIECE_VAL[l] || 0;
        const pstR = isW ? r : 7 - r;
        const mg = val + MG_PST[l][pstR][c];
        const eg = val + EG_PST[l][pstR][c];
        if (isW) {
          mgW += mg;
          egW += eg;
          if (l === 'b') wB++;
          if (l === 'p') {
            wPawnFiles[c]++;
            if (wPawnMaxRank[c] === -1 || r < wPawnMaxRank[c]) wPawnMaxRank[c] = r;
          } else if (l !== 'k') {
            nonKing += l === 'q' ? 9 : l === 'r' ? 5 : 3;
          }
        } else {
          mgW -= mg;
          egW -= eg;
          if (l === 'b') bB++;
          if (l === 'p') {
            bPawnFiles[c]++;
            if (bPawnMinRank[c] === 99 || r > bPawnMinRank[c]) bPawnMinRank[c] = r;
          } else if (l !== 'k') {
            nonKing += l === 'q' ? 9 : l === 'r' ? 5 : 3;
          }
        }
      }
    }

    if (wB >= 2) { mgW += 28; egW += 38; }
    if (bB >= 2) { mgW -= 28; egW -= 38; }

    // Doubled pawn penalty & passed pawn bonus
    for (let c = 0; c < 8; c++) {
      if (wPawnFiles[c] > 1) { mgW -= 14 * (wPawnFiles[c] - 1); egW -= 20 * (wPawnFiles[c] - 1); }
      if (bPawnFiles[c] > 1) { mgW += 14 * (bPawnFiles[c] - 1); egW += 20 * (bPawnFiles[c] - 1); }
    }

    // Passed pawns & pawn shield around castled kings
    for (let r = 1; r < 7; r++) {
      for (let c = 0; c < 8; c++) {
        const p = board[r][c];
        if (!p || p.toLowerCase() !== 'p') continue;
        if (isWhitePiece(p)) {
          let blocked = false;
          for (let fc = Math.max(0, c - 1); fc <= Math.min(7, c + 1); fc++) {
            for (let br = r - 1; br >= 1; br--) {
              if (board[br][fc] === 'p') { blocked = true; break; }
            }
            if (blocked) break;
          }
          if (!blocked) {
            const adv = 6 - r; // 1..5
            const b = [0, 8, 16, 30, 55, 95][adv] || 0;
            mgW += Math.round(b * 0.65);
            egW += Math.round(b * 1.45);
          }
        } else {
          let blocked = false;
          for (let fc = Math.max(0, c - 1); fc <= Math.min(7, c + 1); fc++) {
            for (let wr = r + 1; wr <= 6; wr++) {
              if (board[wr][fc] === 'P') { blocked = true; break; }
            }
            if (blocked) break;
          }
          if (!blocked) {
            const adv = r - 1; // 1..5
            const b = [0, 8, 16, 30, 55, 95][adv] || 0;
            mgW -= Math.round(b * 0.65);
            egW -= Math.round(b * 1.45);
          }
        }
      }
    }

    const egBlend = typeof egBlendOpt === 'number' ? egBlendOpt : clamp((28 - Math.min(28, nonKing)) / 20, 0, 1);
    const whiteScore = mgW * (1 - egBlend) + egW * egBlend;
    return turn === 'b' ? -whiteScore : whiteScore;
  }

  function hasPassedPawnAdvance(board, m, color) {
    if (!m.piece || m.piece.toLowerCase() !== 'p') return false;
    const enemyPawn = color === 'w' ? 'p' : 'P';
    for (let fc = Math.max(0, m.tc - 1); fc <= Math.min(7, m.tc + 1); fc++) {
      if (color === 'w') {
        for (let r = m.tr - 1; r >= 1; r--) if (board[r][fc] === enemyPawn) return false;
      } else {
        for (let r = m.tr + 1; r <= 6; r++) if (board[r][fc] === enemyPawn) return false;
      }
    }
    return true;
  }

  function countDoubledPawns(board, color, file) {
    const target = color === 'w' ? 'P' : 'p';
    let cnt = 0;
    for (let r = 0; r < 8; r++) if (board[r][file] === target) cnt++;
    return cnt;
  }

  function isKingShieldBroken(beforeBoard, afterBoard, m, color) {
    const kPos = findKing(beforeBoard, color);
    if (!kPos) return false;
    const [kr, kc] = kPos;
    const isCastledZone = (kc <= 2 || kc >= 6) && (color === 'w' ? kr === 7 : kr === 0);
    if (!isCastledZone) return false;
    if (m.piece.toLowerCase() === 'p') {
      const myRankBefore = color === 'w' ? 6 : 1;
      if (m.fr === myRankBefore && Math.abs(m.fc - kc) <= 1 && Math.abs(m.tr - m.fr) >= 1) return true;
    }
    // Check if king stepped away into open center
    if (m.piece.toLowerCase() === 'k' && !m.isCastle && m.tc >= 2 && m.tc <= 5) {
      return true;
    }
    return false;
  }

  function attacksEnemyKingZone(board, r, c, pieceType, enemyKingPos) {
    if (!enemyKingPos) return false;
    const [ekr, ekc] = enemyKingPos;
    const dist = Math.max(Math.abs(r - ekr), Math.abs(c - ekc));
    if (dist <= 2) return true;
    if ((pieceType === 'b' || pieceType === 'q') && Math.abs(r - ekr) === Math.abs(c - ekc)) return dist <= 4;
    if ((pieceType === 'r' || pieceType === 'q') && (r === ekr || c === ekc)) return dist <= 4;
    return false;
  }

  function kingCenterDist(r, c) {
    return Math.abs(r - 3.5) + Math.abs(c - 3.5);
  }

  /**
   * Evaluate enemy immediate tactical vulnerability on all pieces of `ownerColor` in `board`.
   * Uses chess.isSquareAttacked pre-filter for speed (~0.02 ms), running full pin-aware SEE
   * only on attacked squares.
   */
  function getFriendlyHangingProfile(board, ownerColor, chess, threats) {
    const enemy = ownerColor === 'w' ? 'b' : 'w';
    let maxHangingCP = 0;
    let totalHangingCP = 0;
    const hangingBySq = {};
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const p = board[r][c];
        if (!p || pieceColor(p) !== ownerColor) continue;
        const l = p.toLowerCase();
        if (l === 'k') continue;
        if (!chess.isSquareAttacked(board, r, c, enemy)) continue;
        const loss = threats.seeCaptureGain(board, r, c, enemy);
        if (loss >= 80) {
          const sq = chess.coordsToSq ? chess.coordsToSq(r, c) : `${String.fromCharCode(97 + c)}${8 - r}`;
          hangingBySq[sq] = loss;
          totalHangingCP += loss;
          if (loss > maxHangingCP) maxHangingCP = loss;
        }
      }
    }
    return { maxHangingCP, totalHangingCP, hangingBySq };
  }

  /**
   * Direct state transition mirroring chess-rules.js applyMoveToState without
   * repeating generateLegalMoves, moveToSAN, or generateFEN on already-legal moves.
   */
  function fastApplyMove(state, move, chess) {
    const board = new Array(8);
    for (let r = 0; r < 8; r++) board[r] = state.board[r].slice();
    const { fr, fc, tr, tc, promo, isCastle, isEp } = move;
    const piece = board[fr][fc];
    const captured = isEp ? board[fr][tc] : board[tr][tc];

    board[fr][fc] = null;
    if (isEp) board[fr][tc] = null;
    board[tr][tc] = promo ? (state.turn === 'w' ? promo.toUpperCase() : promo.toLowerCase()) : piece;

    if (isCastle === 'K') {
      board[fr][5] = board[fr][7];
      board[fr][7] = null;
    } else if (isCastle === 'Q') {
      board[fr][3] = board[fr][0];
      board[fr][0] = null;
    }

    let castling = state.castling === '-' ? '' : state.castling;
    if (castling) {
      if (piece === 'K') castling = castling.replace('K', '').replace('Q', '');
      if (piece === 'k') castling = castling.replace('k', '').replace('q', '');
      if (fr === 7 && fc === 7) castling = castling.replace('K', '');
      if (fr === 7 && fc === 0) castling = castling.replace('Q', '');
      if (fr === 0 && fc === 7) castling = castling.replace('k', '');
      if (fr === 0 && fc === 0) castling = castling.replace('q', '');
      if (tr === 7 && tc === 7) castling = castling.replace('K', '');
      if (tr === 7 && tc === 0) castling = castling.replace('Q', '');
      if (tr === 0 && tc === 7) castling = castling.replace('k', '');
      if (tr === 0 && tc === 0) castling = castling.replace('q', '');
      if (!castling) castling = '-';
    } else {
      castling = '-';
    }

    let ep = '-';
    if (piece.toLowerCase() === 'p' && Math.abs(tr - fr) === 2) {
      const midR = (fr + tr) >> 1;
      ep = chess.coordsToSq ? chess.coordsToSq(midR, fc) : `${String.fromCharCode(97 + fc)}${8 - midR}`;
    }

    const isPawnOrCap = piece.toLowerCase() === 'p' || !!captured;
    return {
      board,
      turn: state.turn === 'w' ? 'b' : 'w',
      castling,
      ep,
      halfmove: isPawnOrCap ? 0 : (state.halfmove || 0) + 1,
      fullmove: state.turn === 'b' ? (state.fullmove || 1) + 1 : (state.fullmove || 1),
    };
  }

  /**
   * Fast geometric check: can move `m` (`to: tr, tc`) possibly deliver a direct
   * check (or discovered check along ray from `fr, fc` -> `kr, kc`)?
   * Eliminates ~95% of speculative makeMove calls inside mate-in-1 detection.
   */
  function moveCouldGiveCheck(m, kr, kc) {
    const pt = m.piece.toLowerCase();
    // Direct check geometry from destination square
    if (pt === 'q' || pt === 'r') {
      if (m.tr === kr || m.tc === kc) return true;
    }
    if (pt === 'q' || pt === 'b') {
      if (Math.abs(m.tr - kr) === Math.abs(m.tc - kc)) return true;
    }
    if (pt === 'n') {
      const dr = Math.abs(m.tr - kr);
      const dc = Math.abs(m.tc - kc);
      if ((dr === 1 && dc === 2) || (dr === 2 && dc === 1)) return true;
    }
    if (pt === 'p') {
      if (Math.abs(m.tr - kr) === 1 && Math.abs(m.tc - kc) === 1) return true;
      if (m.promo) return true;
    }
    // Discovered check ray from source square `(m.fr, m.fc)` to `(kr, kc)`
    if (m.fr === kr || m.fc === kc || Math.abs(m.fr - kr) === Math.abs(m.fc - kc)) return true;
    return false;
  }

  /**
   * Detect opponent immediate mate-in-1 threats when not already in check.
   * Pre-filters candidate opponent replies by check-geometry to avoid full tree scans.
   */
  function hasImmediateMateThreat(state, chess, enemyColor, defenderKingPos) {
    const defenderColor = enemyColor === 'w' ? 'b' : 'w';
    const enemyTurnState = { ...state, turn: enemyColor, ep: '-' };
    const eMoves = chess.generateLegalMoves(enemyTurnState);
    const kr = defenderKingPos ? defenderKingPos[0] : -1;
    const kc = defenderKingPos ? defenderKingPos[1] : -1;
    for (let i = 0; i < eMoves.length; i++) {
      const m = eMoves[i];
      if (kr !== -1 && !moveCouldGiveCheck(m, kr, kc)) continue;
      const nextState = fastApplyMove(enemyTurnState, m, chess);
      if (chess.isInCheck(nextState.board, defenderColor) && chess.generateLegalMoves(nextState).length === 0) {
        return true;
      }
    }
    return false;
  }

  /**
   * Fast double-attack count after move `m` from destination `(m.tr, m.tc)`.
   */
  function countDoubleAttackTargets(board, r, c, moverColor, chess) {
    const p = board[r][c];
    if (!p) return 0;
    const t = p.toLowerCase();
    const myVal = PIECE_VAL[t] || 0;
    const enemy = moverColor === 'w' ? 'b' : 'w';
    let targets = 0;
    const inspect = (tr, tc) => {
      if (tr < 0 || tr >= 8 || tc < 0 || tc >= 8) return;
      const tp = board[tr][tc];
      if (!tp || pieceColor(tp) !== enemy) return;
      const tl = tp.toLowerCase();
      const tVal = PIECE_VAL[tl] || 0;
      if (tl === 'k' || tVal > myVal || !chess.isSquareAttacked(board, tr, tc, enemy)) {
        targets++;
      }
    };
    if (t === 'n') {
      for (const [dr, dc] of [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]]) inspect(r + dr, c + dc);
    } else if (t === 'p') {
      const dir = moverColor === 'w' ? -1 : 1;
      inspect(r + dir, c - 1);
      inspect(r + dir, c + 1);
    } else if (t === 'b' || t === 'r' || t === 'q') {
      const dirs = t === 'b'
        ? [[-1, -1], [-1, 1], [1, -1], [1, 1]]
        : t === 'r'
          ? [[-1, 0], [1, 0], [0, -1], [0, 1]]
          : [[-1, -1], [-1, 1], [1, -1], [1, 1], [-1, 0], [1, 0], [0, -1], [0, 1]];
      for (const [dr, dc] of dirs) {
        let nr = r + dr;
        let nc = c + dc;
        while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
          if (board[nr][nc]) { inspect(nr, nc); break; }
          nr += dr;
          nc += dc;
        }
      }
    }
    return targets;
  }

  /**
   * Compute position context and fast 1-ply SEE evaluations + rich human features for ALL legal moves.
   * Zero dependency on human_uci (never peeks at ground truth).
   */
  function evaluatePositionAndLegalMoves(fen, options = {}) {
    const chess = ns.chess;
    const threats = ns.threats;
    if (!chess || !threats) throw new Error('chess-rules.js and threat-detection.js must be loaded');

    const state = chess.parseFEN(fen);
    if (!state) return null;

    const legalMoves = chess.generateLegalMoves(state);
    const turn = state.turn;
    const enemy = turn === 'w' ? 'b' : 'w';
    const turnName = turn === 'w' ? 'white' : 'black';

    const phaseInfo = detectContinuousPhase(state.board, state.fullmove);
    const baseStaticCP = staticEvalBoard(state.board, turn, phaseInfo.egBlend);
    const enemyKingPos = findKing(state.board, enemy);
    const myKingPos = findKing(state.board, turn);
    const inCheck = chess.isInCheck(state.board, turn);

    // Run pre-move pin/hanging/threat scan once
    const threatRep = threats.analyzePosition(fen, { maxThreats: 20 });
    const squareMap = (threatRep && threatRep.squareMap) || {};
    let preMaxHangingCP = 0;
    let preTotalHangingCP = 0;
    const preFriendlyHanging = {};
    for (const sq of Object.keys(squareMap)) {
      const e = squareMap[sq];
      if (e.color === turnName && e.isHanging) {
        preFriendlyHanging[sq] = e.seeLossForOwner;
        preTotalHangingCP += e.seeLossForOwner;
        if (e.seeLossForOwner > preMaxHangingCP) preMaxHangingCP = e.seeLossForOwner;
      }
    }
    const preThreatList = (threatRep && threatRep.threats) || [];
    const preHasOppMateThreat = preThreatList.some((t) => t.type === 'mate_threat' && t.attackingSide !== turnName);
    const preHasMyMateIn1 = preThreatList.some((t) => t.type === 'mate_threat' && t.attackingSide === turnName);
    const tacThreatCount = preThreatList.filter((t) => t.severity === 'critical' || t.severity === 'high').length;

    const fastCheckMateIn1 = options.checkAllowsMateIn1 !== false;
    // Pre-collect friendly piece positions (at most 16 items vs scanning 64 squares inside the loop)
    const preFriendlySquares = [];
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const p = state.board[r][c];
        if (p && pieceColor(p) === turn && p.toLowerCase() !== 'k') {
          preFriendlySquares.push([r, c]);
        }
      }
    }

    const moveEntries = [];
    let bestJsRawCP = -Infinity;

    for (let i = 0; i < legalMoves.length; i++) {
      const m = legalMoves[i];
      const afterState = fastApplyMove(state, m, chess);
      const afterBoard = afterState.board;
      const lPiece = m.piece.toLowerCase();
      const capVal = m.captured ? (PIECE_VAL[m.captured.toLowerCase()] || 0) : 0;
      const promoGain = m.promo ? Math.max(0, (PIECE_VAL[m.promo] || 0) - 100) : 0;
      const isCheck = chess.isInCheck(afterBoard, enemy);

      // Checkmate delivered? Only check generateLegalMoves(afterState) when giving check!
      let deliversMate = false;
      if (isCheck) {
        deliversMate = chess.generateLegalMoves(afterState).length === 0;
      }

      // Pin-aware SEE on destination square AFTER moving
      let destSeeLossCP = 0;
      if (!deliversMate && chess.isSquareAttacked(afterBoard, m.tr, m.tc, enemy)) {
        destSeeLossCP = Math.max(0, threats.seeCaptureGain(afterBoard, m.tr, m.tc, enemy));
      }

      // Check opponent's hanging attacks on our OTHER pieces after move m (iterates <=15 squares instead of 64)
      let postOtherHangingMax = 0;
      let postOtherHangingSum = 0;
      if (!deliversMate) {
        for (let fi = 0; fi < preFriendlySquares.length; fi++) {
          const [r, c] = preFriendlySquares[fi];
          if (r === m.fr && c === m.fc) continue; // moved piece now at (m.tr, m.tc)
          if (r === m.tr && c === m.tc) continue;
          const p = afterBoard[r][c];
          if (!p || pieceColor(p) !== turn) continue;
          if (!chess.isSquareAttacked(afterBoard, r, c, enemy)) continue;
          const seeLoss = Math.max(0, threats.seeCaptureGain(afterBoard, r, c, enemy));
          if (seeLoss >= 80) {
            postOtherHangingSum += seeLoss;
            if (seeLoss > postOtherHangingMax) postOtherHangingMax = seeLoss;
          }
        }
      }

      // Check whether move m allows immediate mate-in-1 when king safety or mate pressure exists
      let allowsMateIn1 = false;
      if (!deliversMate && fastCheckMateIn1) {
        if (preHasOppMateThreat || lPiece === 'k' || isKingShieldBroken(state.board, afterBoard, m, turn) || postOtherHangingMax >= 300) {
          const afterMyKing = lPiece === 'k' ? [m.tr, m.tc] : myKingPos;
          allowsMateIn1 = hasImmediateMateThreat(afterState, chess, enemy, afterMyKing);
        }
      }

      const netCaptureSeeCP = capVal > 0 ? (capVal + promoGain - destSeeLossCP) : 0;
      const isCleanCapture = capVal > 0 && netCaptureSeeCP >= 40;
      const isLosingCapture = capVal > 0 && netCaptureSeeCP <= -50;
      const isVerifiedSacrifice = !deliversMate && destSeeLossCP >= 100 && (capVal + promoGain - destSeeLossCP) <= -90;

      // Did move flee an attacked/hanging friendly piece OR resolve a hanging threat?
      const wasSourceHanging = (preFriendlyHanging[m.from] || 0);
      const savedHangingCP = Math.max(0, wasSourceHanging - destSeeLossCP) + Math.max(0, preTotalHangingCP - wasSourceHanging - postOtherHangingSum);
      const newlyExposedOtherCP = Math.max(0, postOtherHangingMax - (preMaxHangingCP - (wasSourceHanging >= preMaxHangingCP ? wasSourceHanging : 0)));
      const ignoredPreHangingCP = preMaxHangingCP >= 150 && Math.max(destSeeLossCP, postOtherHangingMax) >= preMaxHangingCP * 0.85 ? preMaxHangingCP : 0;

      // Static positional eval from mover's side after move
      const afterStaticForMover = -staticEvalBoard(afterBoard, enemy, phaseInfo.egBlend);
      const staticGainCP = afterStaticForMover - baseStaticCP; // already includes capVal + promoGain + PSQT delta

      // Clean 1-ply quiescence-like evaluation score from mover perspective
      let worstHangingAfter = Math.max(destSeeLossCP, postOtherHangingMax * 0.92);
      if (isCheck && destSeeLossCP <= 120) worstHangingAfter *= 0.85; // forcing check mitigates slow response slightly
      const doubleAtkCount = deliversMate ? 0 : countDoubleAttackTargets(afterBoard, m.tr, m.tc, turn, chess);
      const forkBonusCP = !deliversMate && doubleAtkCount >= 2 && destSeeLossCP <= 50 ? 65 : 0;

      const jsRawCP = deliversMate
        ? 10000
        : allowsMateIn1
          ? -9000
          : (capVal + promoGain) + (staticGainCP - (capVal + promoGain)) * 0.55 - worstHangingAfter + forkBonusCP;

      if (jsRawCP > bestJsRawCP) bestJsRawCP = jsRawCP;

      const isQueenTrade = Boolean(lPiece === 'q' && m.captured && m.captured.toLowerCase() === 'q');
      const isCenterMove = m.tr >= 2 && m.tr <= 5 && m.tc >= 2 && m.tc <= 5;
      const isCoreCenter = m.tr >= 3 && m.tr <= 4 && m.tc >= 3 && m.tc <= 4;
      const startBackRank = turn === 'w' ? 7 : 0;
      const isDevelopment = (lPiece === 'n' || lPiece === 'b') && m.fr === startBackRank && m.tr !== startBackRank;
      const isPawnPush = lPiece === 'p';
      const isPassedPush = isPawnPush && hasPassedPawnAdvance(state.board, m, turn);
      const isKingMove = lPiece === 'k' && !m.isCastle;
      const kingEndgameDelta = (lPiece === 'k' && phaseInfo.egBlend > 0.45 && myKingPos)
        ? (kingCenterDist(m.fr, m.fc) - kingCenterDist(m.tr, m.tc))
        : 0;
      const atkKingZone = attacksEnemyKingZone(afterBoard, m.tr, m.tc, lPiece, enemyKingPos);
      const shieldBroken = isKingShieldBroken(state.board, afterBoard, m, turn);
      const doubledBefore = isPawnPush && m.tc !== m.fc ? countDoubledPawns(state.board, turn, m.tc) : 0;
      const createsDoubled = isPawnPush && m.tc !== m.fc && doubledBefore >= 1;

      moveEntries.push({
        uci: m.uci,
        san: null,
        piece: lPiece,
        from: m.from,
        to: m.to,
        isCapture: capVal > 0,
        capVal,
        promoGain,
        isPromotion: Boolean(m.promo),
        isCheck,
        isSafeCheck: isCheck && destSeeLossCP <= 60,
        deliversMate,
        allowsMateIn1,
        isCastling: Boolean(m.isCastle),
        isQueenTrade,
        isDevelopment,
        isCenterMove,
        isCoreCenter,
        isPawnPush,
        isPassedPush,
        isKingMove,
        kingEndgameDelta,
        attacksEnemyKingZone: atkKingZone,
        shieldBroken,
        createsDoubled,
        destSeeLossCP,
        postOtherHangingMax,
        worstHangingAfter,
        netCaptureSeeCP,
        isCleanCapture,
        isLosingCapture,
        isVerifiedSacrifice,
        wasSourceHanging,
        savedHangingCP,
        newlyExposedOtherCP,
        ignoredPreHangingCP,
        doubleAttackCount: doubleAtkCount,
        staticGainCP,
        jsRawCP,
      });
    }

    // Normalize relative JS centipawn loss across all legal moves
    for (let i = 0; i < moveEntries.length; i++) {
      moveEntries[i].jsCpLoss = Math.max(0, bestJsRawCP - moveEntries[i].jsRawCP);
    }

    const materialDiff = (phaseInfo.mat.w - phaseInfo.mat.b) * 100 + (phaseInfo.mat.wPawns - phaseInfo.mat.bPawns) * 100;
    const moverMaterialLead = turn === 'w' ? materialDiff : -materialDiff;

    return {
      fen,
      turn,
      fullmove: state.fullmove,
      halfmove: state.halfmove,
      legalCount: moveEntries.length,
      inCheck,
      egBlend: phaseInfo.egBlend,
      phaseName: phaseInfo.phaseName,
      queenPresent: (phaseInfo.mat.wQueens + phaseInfo.mat.bQueens) > 0,
      moverMaterialLead,
      preMaxHangingCP,
      preHasOppMateThreat,
      preHasMyMateIn1,
      tacThreatCount,
      bestJsRawCP,
      moves: moveEntries,
    };
  }

  exp.evalFast = {
    PIECE_VAL,
    staticEvalBoard,
    detectContinuousPhase,
    evaluatePositionAndLegalMoves,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exp.evalFast;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
