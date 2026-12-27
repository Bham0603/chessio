// =============================================================================
// engine/neural/chess-rules-compat.js — Offline Chess Rules Adapter (M11.2)
// =============================================================================
// Worker / Browser / Node-compatible copy & fast-helper extension of:
//   Repo:   chessio-v1.0 (dev branch)
//   File:   src/core/chess-rules.js
//   Commit: cb546a4664b3dcff70191b253f0f6c17a12518ca
//   SHA256: EC434FD75B846D239E117995903A4730F8C5C46CD8C11027D1A253A2A0E9100B
//
// Preserves 100% legal move, FEN, SAN, castling, en-passant, promotion, and
// terminal-state semantics of Chessio's src/core/chess-rules.js while adding
// fast quiescence-search helpers (hasAnyLegalMove, generateLegalCapturesAndPromotions,
// validateStrictFEN, positionKey4) without touching the production repository.
// =============================================================================

(function (global) {
  'use strict';

  const SOURCE_METADATA = Object.freeze({
    sourceRepo: 'chessio-v1.0',
    sourcePath: 'src/core/chess-rules.js',
    sourceCommit: 'cb546a4664b3dcff70191b253f0f6c17a12518ca',
    sourceSha256: 'EC434FD75B846D239E117995903A4730F8C5C46CD8C11027D1A253A2A0E9100B',
  });

  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const START_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
  const FILES = 'abcdefgh';
  const KNIGHT_DELTAS = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
  const BISHOP_DIRS = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
  const ROOK_DIRS = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  const VALID_PIECES = 'pnbrqkPNBRQK';

  function isColor(piece, color) {
    if (!piece) return false;
    return color === 'w' ? piece === piece.toUpperCase() : piece === piece.toLowerCase();
  }

  function cloneBoard(board) {
    return [
      board[0].slice(),
      board[1].slice(),
      board[2].slice(),
      board[3].slice(),
      board[4].slice(),
      board[5].slice(),
      board[6].slice(),
      board[7].slice(),
    ];
  }

  function sqToCoords(sq) {
    if (!sq || typeof sq !== 'string' || sq.length < 2) return null;
    const col = sq.charCodeAt(0) - 97;
    const row = 8 - parseInt(sq[1], 10);
    if (col < 0 || col > 7 || row < 0 || row > 7 || Number.isNaN(row)) return null;
    return [row, col];
  }

  function coordsToSq(row, col) {
    return FILES[col] + String(8 - row);
  }

  function boardToPlacement(board) {
    const ranks = [];
    for (let r = 0; r < 8; r++) {
      let s = '';
      let empty = 0;
      const row = board[r];
      for (let c = 0; c < 8; c++) {
        const p = row[c];
        if (!p) {
          empty++;
        } else {
          if (empty > 0) { s += empty; empty = 0; }
          s += p;
        }
      }
      if (empty > 0) s += empty;
      ranks.push(s);
    }
    return ranks.join('/');
  }

  /**
   * Parse FEN into position state, preserving exact semantics of production parseFEN.
   */
  function parseFEN(fen) {
    if (typeof fen !== 'string') return null;
    const parts = fen.trim().split(/\s+/);
    if (parts.length < 2) return null;

    const rows = parts[0].split('/');
    if (rows.length !== 8) return null;

    const board = Array.from({ length: 8 }, () => Array(8).fill(null));
    let whiteKings = 0;
    let blackKings = 0;

    for (let r = 0; r < 8; r++) {
      let c = 0;
      for (const ch of rows[r]) {
        if (ch >= '1' && ch <= '8') {
          c += parseInt(ch, 10);
        } else if (VALID_PIECES.includes(ch)) {
          if (c >= 8) return null;
          if (ch === 'K') whiteKings++;
          if (ch === 'k') blackKings++;
          board[r][c++] = ch;
        } else {
          return null;
        }
      }
      if (c !== 8) return null;
    }

    if (whiteKings !== 1 || blackKings !== 1) return null;

    const turn = parts[1] === 'b' ? 'b' : parts[1] === 'w' ? 'w' : null;
    if (!turn) return null;

    const rawCastling = parts[2] || '-';
    let castling = '';
    if (rawCastling !== '-') {
      if (rawCastling.includes('K') && board[7][4] === 'K' && board[7][7] === 'R') castling += 'K';
      if (rawCastling.includes('Q') && board[7][4] === 'K' && board[7][0] === 'R') castling += 'Q';
      if (rawCastling.includes('k') && board[0][4] === 'k' && board[0][7] === 'r') castling += 'k';
      if (rawCastling.includes('q') && board[0][4] === 'k' && board[0][0] === 'r') castling += 'q';
    }
    if (!castling) castling = '-';

    const ep = parts[3] && parts[3] !== '-' && sqToCoords(parts[3]) ? parts[3] : '-';
    const halfmove = parts[4] != null && !Number.isNaN(parseInt(parts[4], 10))
      ? Math.max(0, parseInt(parts[4], 10))
      : 0;
    const fullmove = parts[5] != null && !Number.isNaN(parseInt(parts[5], 10))
      ? Math.max(1, parseInt(parts[5], 10))
      : 1;

    return { board, turn, castling, ep, halfmove, fullmove };
  }

  /**
   * Strict FEN validation for engine / worker entrypoints:
   * Checks structural syntax AND verifies that the side not to move is not in check.
   */
  function validateStrictFEN(fen) {
    if (typeof fen !== 'string') return { ok: false, error: 'FEN must be a string' };
    const trimmed = fen.trim();
    if (!trimmed) return { ok: false, error: 'Empty FEN string' };
    const parts = trimmed.split(/\s+/);
    if (parts.length < 4 || parts.length > 6) {
      return { ok: false, error: `Invalid FEN field count: ${parts.length}` };
    }
    if (parts[1] !== 'w' && parts[1] !== 'b') {
      return { ok: false, error: `Invalid side to move: ${parts[1]}` };
    }
    if (!/^(-|[KQkq]{1,4})$/.test(parts[2])) {
      return { ok: false, error: `Invalid castling field: ${parts[2]}` };
    }
    if (parts[3] !== '-' && !/^[a-h][36]$/.test(parts[3])) {
      return { ok: false, error: `Invalid en passant square: ${parts[3]}` };
    }
    if (parts[4] !== undefined && !/^\d+$/.test(parts[4])) {
      return { ok: false, error: `Invalid halfmove clock: ${parts[4]}` };
    }
    if (parts[5] !== undefined && (!/^\d+$/.test(parts[5]) || parseInt(parts[5], 10) < 1)) {
      return { ok: false, error: `Invalid fullmove number: ${parts[5]}` };
    }

    const state = parseFEN(trimmed);
    if (!state) {
      return { ok: false, error: 'Invalid board placement or missing/duplicate king' };
    }

    // No pawns allowed on ranks 1 or 8
    for (let c = 0; c < 8; c++) {
      const top = state.board[0][c];
      const bot = state.board[7][c];
      if (top === 'P' || top === 'p' || bot === 'P' || bot === 'p') {
        return { ok: false, error: 'Illegal pawn on rank 1 or 8' };
      }
    }

    const enemy = state.turn === 'w' ? 'b' : 'w';
    if (isInCheck(state.board, enemy)) {
      return { ok: false, error: 'Illegal position: non-moving king is already in check' };
    }

    return { ok: true, state };
  }

  function generateFEN(state) {
    return [
      boardToPlacement(state.board),
      state.turn,
      state.castling || '-',
      state.ep || '-',
      String(state.halfmove ?? 0),
      String(state.fullmove ?? 1),
    ].join(' ');
  }

  function validateFEN(fen) {
    return parseFEN(fen) !== null;
  }

  function samePosition(fenA, fenB, includeMetadata = false) {
    if (!fenA || !fenB) return false;
    const a = fenA.trim().split(/\s+/);
    const b = fenB.trim().split(/\s+/);
    if (includeMetadata) {
      return a.slice(0, 4).join(' ') === b.slice(0, 4).join(' ');
    }
    return a[0] === b[0] && (a[1] || 'w') === (b[1] || 'w');
  }

  function positionKey4(state) {
    return `${boardToPlacement(state.board)} ${state.turn} ${state.castling || '-'} ${state.ep || '-'}`;
  }

  function isSquareAttacked(board, targetRow, targetCol, byColor) {
    const pawnDir = byColor === 'w' ? 1 : -1;
    const pawnChar = byColor === 'w' ? 'P' : 'p';
    for (let i = 0; i < 2; i++) {
      const dc = i === 0 ? -1 : 1;
      const r = targetRow + pawnDir;
      const c = targetCol + dc;
      if (r >= 0 && r < 8 && c >= 0 && c < 8 && board[r][c] === pawnChar) return true;
    }

    const knightChar = byColor === 'w' ? 'N' : 'n';
    for (let i = 0; i < 8; i++) {
      const r = targetRow + KNIGHT_DELTAS[i][0];
      const c = targetCol + KNIGHT_DELTAS[i][1];
      if (r >= 0 && r < 8 && c >= 0 && c < 8 && board[r][c] === knightChar) return true;
    }

    const kingChar = byColor === 'w' ? 'K' : 'k';
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        const r = targetRow + dr;
        const c = targetCol + dc;
        if (r >= 0 && r < 8 && c >= 0 && c < 8 && board[r][c] === kingChar) return true;
      }
    }

    const bChar = byColor === 'w' ? 'B' : 'b';
    const qChar = byColor === 'w' ? 'Q' : 'q';
    for (let d = 0; d < 4; d++) {
      const dr = BISHOP_DIRS[d][0];
      const dc = BISHOP_DIRS[d][1];
      let r = targetRow + dr;
      let c = targetCol + dc;
      while (r >= 0 && r < 8 && c >= 0 && c < 8) {
        const p = board[r][c];
        if (p) {
          if (p === bChar || p === qChar) return true;
          break;
        }
        r += dr;
        c += dc;
      }
    }

    const rChar = byColor === 'w' ? 'R' : 'r';
    for (let d = 0; d < 4; d++) {
      const dr = ROOK_DIRS[d][0];
      const dc = ROOK_DIRS[d][1];
      let r = targetRow + dr;
      let c = targetCol + dc;
      while (r >= 0 && r < 8 && c >= 0 && c < 8) {
        const p = board[r][c];
        if (p) {
          if (p === rChar || p === qChar) return true;
          break;
        }
        r += dr;
        c += dc;
      }
    }
    return false;
  }

  function findKing(board, color) {
    const k = color === 'w' ? 'K' : 'k';
    for (let r = 0; r < 8; r++) {
      const row = board[r];
      for (let c = 0; c < 8; c++) {
        if (row[c] === k) return [r, c];
      }
    }
    return null;
  }

  function isInCheck(stateOrBoard, color) {
    const board = Array.isArray(stateOrBoard) ? stateOrBoard : stateOrBoard.board;
    const c = color || stateOrBoard.turn;
    const pos = findKing(board, c);
    if (!pos) return false;
    return isSquareAttacked(board, pos[0], pos[1], c === 'w' ? 'b' : 'w');
  }

  function applyMoveToState(state, move) {
    const board = cloneBoard(state.board);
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
    }
    if (!castling) castling = '-';

    let ep = '-';
    if (piece && piece.toLowerCase() === 'p' && Math.abs(tr - fr) === 2) {
      ep = coordsToSq((fr + tr) / 2, fc);
    }

    const isPawnOrCap = (piece && piece.toLowerCase() === 'p') || !!captured;
    const halfmove = isPawnOrCap ? 0 : (state.halfmove || 0) + 1;
    const fullmove = state.turn === 'b' ? (state.fullmove || 1) + 1 : (state.fullmove || 1);

    return {
      board,
      turn: state.turn === 'w' ? 'b' : 'w',
      castling,
      ep,
      halfmove,
      fullmove,
    };
  }

  function generateLegalMovesInternal(state, capturesAndPromosOnly) {
    if (!state) return [];
    const { board, turn, castling, ep } = state;
    const enemy = turn === 'w' ? 'b' : 'w';
    const epCoords = ep && ep !== '-' ? sqToCoords(ep) : null;
    const moves = [];

    const pushIfLegal = (fr, fc, tr, tc, extra = {}) => {
      const candidate = {
        fr, fc, tr, tc,
        from: coordsToSq(fr, fc),
        to: coordsToSq(tr, tc),
        piece: board[fr][fc],
        captured: extra.isEp ? board[fr][tc] : board[tr][tc],
        promo: extra.promo || null,
        isCastle: extra.isCastle || null,
        isEp: !!extra.isEp,
      };
      candidate.uci = candidate.from + candidate.to + (candidate.promo || '');
      const next = applyMoveToState(state, candidate);
      if (!isInCheck(next.board, turn)) {
        moves.push(candidate);
      }
    };

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const piece = board[r][c];
        if (!piece || !isColor(piece, turn)) continue;
        const type = piece.toLowerCase();

        if (type === 'p') {
          const dir = turn === 'w' ? -1 : 1;
          const startRow = turn === 'w' ? 6 : 1;
          const promoRow = turn === 'w' ? 0 : 7;
          const oneR = r + dir;

          if (oneR >= 0 && oneR < 8 && !board[oneR][c]) {
            if (oneR === promoRow) {
              for (const pr of ['q', 'r', 'b', 'n']) pushIfLegal(r, c, oneR, c, { promo: pr });
            } else if (!capturesAndPromosOnly) {
              pushIfLegal(r, c, oneR, c);
              const twoR = r + 2 * dir;
              if (r === startRow && !board[twoR][c]) {
                pushIfLegal(r, c, twoR, c);
              }
            }
          }

          for (const dc of [-1, 1]) {
            const nc = c + dc;
            if (nc < 0 || nc > 7 || oneR < 0 || oneR > 7) continue;
            const target = board[oneR][nc];
            if (target && isColor(target, enemy)) {
              if (oneR === promoRow) {
                for (const pr of ['q', 'r', 'b', 'n']) pushIfLegal(r, c, oneR, nc, { promo: pr });
              } else {
                pushIfLegal(r, c, oneR, nc);
              }
            } else if (!target && epCoords && epCoords[0] === oneR && epCoords[1] === nc) {
              const adj = board[r][nc];
              if (adj && adj.toLowerCase() === 'p' && isColor(adj, enemy)) {
                pushIfLegal(r, c, oneR, nc, { isEp: true });
              }
            }
          }
        } else if (type === 'n') {
          for (const [dr, dc] of KNIGHT_DELTAS) {
            const nr = r + dr;
            const nc = c + dc;
            if (nr < 0 || nr >= 8 || nc < 0 || nc >= 8) continue;
            const t = board[nr][nc];
            if (capturesAndPromosOnly) {
              if (t && isColor(t, enemy)) pushIfLegal(r, c, nr, nc);
            } else if (!isColor(t, turn)) {
              pushIfLegal(r, c, nr, nc);
            }
          }
        } else if (type === 'b' || type === 'r' || type === 'q') {
          const dirs = type === 'b' ? BISHOP_DIRS : type === 'r' ? ROOK_DIRS : BISHOP_DIRS.concat(ROOK_DIRS);
          for (const [dr, dc] of dirs) {
            let nr = r + dr;
            let nc = c + dc;
            while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
              const t = board[nr][nc];
              if (!t) {
                if (!capturesAndPromosOnly) pushIfLegal(r, c, nr, nc);
              } else {
                if (isColor(t, enemy)) pushIfLegal(r, c, nr, nc);
                break;
              }
              nr += dr;
              nc += dc;
            }
          }
        } else if (type === 'k') {
          for (let dr = -1; dr <= 1; dr++) {
            for (let dc = -1; dc <= 1; dc++) {
              if (dr === 0 && dc === 0) continue;
              const nr = r + dr;
              const nc = c + dc;
              if (nr < 0 || nr >= 8 || nc < 0 || nc >= 8) continue;
              const t = board[nr][nc];
              if (capturesAndPromosOnly) {
                if (t && isColor(t, enemy)) pushIfLegal(r, c, nr, nc);
              } else if (!isColor(t, turn)) {
                pushIfLegal(r, c, nr, nc);
              }
            }
          }

          if (!capturesAndPromosOnly) {
            const homeRow = turn === 'w' ? 7 : 0;
            if (r === homeRow && c === 4 && !isSquareAttacked(board, r, c, enemy)) {
              const kRight = turn === 'w' ? 'K' : 'k';
              const qRight = turn === 'w' ? 'Q' : 'q';
              if (castling.includes(kRight) && !board[homeRow][5] && !board[homeRow][6] &&
                  board[homeRow][7] === (turn === 'w' ? 'R' : 'r') &&
                  !isSquareAttacked(board, homeRow, 5, enemy) &&
                  !isSquareAttacked(board, homeRow, 6, enemy)) {
                pushIfLegal(r, c, homeRow, 6, { isCastle: 'K' });
              }
              if (castling.includes(qRight) && !board[homeRow][3] && !board[homeRow][2] && !board[homeRow][1] &&
                  board[homeRow][0] === (turn === 'w' ? 'R' : 'r') &&
                  !isSquareAttacked(board, homeRow, 3, enemy) &&
                  !isSquareAttacked(board, homeRow, 2, enemy)) {
                pushIfLegal(r, c, homeRow, 2, { isCastle: 'Q' });
              }
            }
          }
        }
      }
    }

    return moves;
  }

  function generateLegalMoves(stateOrFen) {
    const state = typeof stateOrFen === 'string' ? parseFEN(stateOrFen) : stateOrFen;
    return generateLegalMovesInternal(state, false);
  }

  function generateLegalCapturesAndPromotions(stateOrFen) {
    const state = typeof stateOrFen === 'string' ? parseFEN(stateOrFen) : stateOrFen;
    return generateLegalMovesInternal(state, true);
  }

  /**
   * Fast early-exit check whether the side to move has at least one legal move.
   * Identical truthiness to `generateLegalMoves(state).length > 0`, much faster at leaves.
   */
  function hasAnyLegalMove(stateOrFen) {
    const state = typeof stateOrFen === 'string' ? parseFEN(stateOrFen) : stateOrFen;
    if (!state) return false;
    const { board, turn, ep } = state;
    const enemy = turn === 'w' ? 'b' : 'w';
    const epCoords = ep && ep !== '-' ? sqToCoords(ep) : null;

    const testPseudo = (fr, fc, tr, tc, isEp) => {
      const savedFrom = board[fr][fc];
      const savedTo = board[tr][tc];
      const savedEp = isEp ? board[fr][tc] : null;
      board[tr][tc] = savedFrom;
      board[fr][fc] = null;
      if (isEp) board[fr][tc] = null;
      const inCheck = isInCheck(board, turn);
      board[fr][fc] = savedFrom;
      board[tr][tc] = savedTo;
      if (isEp) board[fr][tc] = savedEp;
      return !inCheck;
    };

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const piece = board[r][c];
        if (!piece || !isColor(piece, turn)) continue;
        const type = piece.toLowerCase();

        if (type === 'p') {
          const dir = turn === 'w' ? -1 : 1;
          const startRow = turn === 'w' ? 6 : 1;
          const oneR = r + dir;
          if (oneR >= 0 && oneR < 8 && !board[oneR][c]) {
            if (testPseudo(r, c, oneR, c, false)) return true;
            const twoR = r + 2 * dir;
            if (r === startRow && !board[twoR][c] && testPseudo(r, c, twoR, c, false)) return true;
          }
          for (const dc of [-1, 1]) {
            const nc = c + dc;
            if (nc < 0 || nc > 7 || oneR < 0 || oneR > 7) continue;
            const target = board[oneR][nc];
            if (target && isColor(target, enemy)) {
              if (testPseudo(r, c, oneR, nc, false)) return true;
            } else if (!target && epCoords && epCoords[0] === oneR && epCoords[1] === nc) {
              const adj = board[r][nc];
              if (adj && adj.toLowerCase() === 'p' && isColor(adj, enemy) && testPseudo(r, c, oneR, nc, true)) {
                return true;
              }
            }
          }
        } else if (type === 'n') {
          for (const [dr, dc] of KNIGHT_DELTAS) {
            const nr = r + dr;
            const nc = c + dc;
            if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8 && !isColor(board[nr][nc], turn)) {
              if (testPseudo(r, c, nr, nc, false)) return true;
            }
          }
        } else if (type === 'b' || type === 'r' || type === 'q') {
          const dirs = type === 'b' ? BISHOP_DIRS : type === 'r' ? ROOK_DIRS : BISHOP_DIRS.concat(ROOK_DIRS);
          for (const [dr, dc] of dirs) {
            let nr = r + dr;
            let nc = c + dc;
            while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
              const t = board[nr][nc];
              if (!t) {
                if (testPseudo(r, c, nr, nc, false)) return true;
              } else {
                if (isColor(t, enemy) && testPseudo(r, c, nr, nc, false)) return true;
                break;
              }
              nr += dr;
              nc += dc;
            }
          }
        } else if (type === 'k') {
          for (let dr = -1; dr <= 1; dr++) {
            for (let dc = -1; dc <= 1; dc++) {
              if (dr === 0 && dc === 0) continue;
              const nr = r + dr;
              const nc = c + dc;
              if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8 && !isColor(board[nr][nc], turn)) {
                if (testPseudo(r, c, nr, nc, false)) return true;
              }
            }
          }
        }
      }
    }

    return false;
  }

  function isLegalMove(stateOrFen, uciMove) {
    if (!uciMove || typeof uciMove !== 'string') return false;
    const norm = uciMove.trim().toLowerCase();
    const moves = generateLegalMoves(stateOrFen);
    return moves.some((m) => m.uci === norm);
  }

  function moveToSAN(stateOrFen, uciOrMove, precomputedLegal = null) {
    const state = typeof stateOrFen === 'string' ? parseFEN(stateOrFen) : stateOrFen;
    if (!state) return typeof uciOrMove === 'string' ? uciOrMove : '';

    const legal = precomputedLegal || generateLegalMoves(state);
    const uci = typeof uciOrMove === 'string' ? uciOrMove.trim().toLowerCase() : uciOrMove?.uci;
    const move = legal.find((m) => m.uci === uci);
    if (!move) return uci || '';

    let san = '';
    const type = move.piece.toLowerCase();
    if (move.isCastle === 'K') {
      san = 'O-O';
    } else if (move.isCastle === 'Q') {
      san = 'O-O-O';
    } else if (type === 'p') {
      if (move.captured) {
        san = `${move.from[0]}x${move.to}`;
      } else {
        san = move.to;
      }
      if (move.promo) san += `=${move.promo.toUpperCase()}`;
    } else {
      san = type.toUpperCase();
      const others = legal.filter(
        (m) => m.uci !== move.uci && m.piece === move.piece && m.to === move.to
      );
      if (others.length > 0) {
        const sameFile = others.some((m) => m.fc === move.fc);
        const sameRank = others.some((m) => m.fr === move.fr);
        if (!sameFile) san += move.from[0];
        else if (!sameRank) san += move.from[1];
        else san += move.from;
      }
      if (move.captured) san += 'x';
      san += move.to;
    }

    const next = applyMoveToState(state, move);
    if (isInCheck(next.board, next.turn)) {
      san += hasAnyLegalMove(next) ? '+' : '#';
    }
    return san;
  }

  function pvToSAN(fen, pvMoves) {
    let state = typeof fen === 'string' ? parseFEN(fen) : fen;
    if (!state || !Array.isArray(pvMoves)) return [];

    const out = [];
    for (const uci of pvMoves) {
      const legal = generateLegalMoves(state);
      const matched = legal.find((m) => m.uci === String(uci).toLowerCase());
      if (!matched) {
        out.push(uci);
        break;
      }
      out.push(moveToSAN(state, matched, legal));
      state = applyMoveToState(state, matched);
    }
    return out;
  }

  function makeMove(stateOrFen, uciOrSan) {
    const state = typeof stateOrFen === 'string' ? parseFEN(stateOrFen) : stateOrFen;
    if (!state || typeof uciOrSan !== 'string') return null;

    const legal = generateLegalMoves(state);
    const trimmed = uciOrSan.trim();
    let move = legal.find((m) => m.uci === trimmed.toLowerCase());
    if (!move) {
      const normalizeSan = (s) => s
        .replace(/^0-0-0([+#!?]*)$/, 'O-O-O$1')
        .replace(/^0-0([+#!?]*)$/, 'O-O$1')
        .replace(/^([a-h][18])([QRBN])([+#!?]*)$/i, (_, sq, pr, suf) => `${sq}=${pr.toUpperCase()}${suf}`)
        .replace(/^([a-h]x[a-h][18])([QRBN])([+#!?]*)$/i, (_, cap, pr, suf) => `${cap}=${pr.toUpperCase()}${suf}`)
        .replace(/[+#!?]+$/g, '');
      const targetSan = normalizeSan(trimmed);
      move = legal.find((m) => normalizeSan(moveToSAN(state, m, legal)) === targetSan);
    }
    if (!move) return null;

    const san = moveToSAN(state, move, legal);
    const nextState = applyMoveToState(state, move);
    return {
      move,
      san,
      uci: move.uci,
      state: nextState,
      fen: generateFEN(nextState),
    };
  }

  function isCheckmate(stateOrFen) {
    const state = typeof stateOrFen === 'string' ? parseFEN(stateOrFen) : stateOrFen;
    if (!state) return false;
    return isInCheck(state.board, state.turn) && !hasAnyLegalMove(state);
  }

  function isStalemate(stateOrFen) {
    const state = typeof stateOrFen === 'string' ? parseFEN(stateOrFen) : stateOrFen;
    if (!state) return false;
    return !isInCheck(state.board, state.turn) && !hasAnyLegalMove(state);
  }

  function isInsufficientMaterial(stateOrFen) {
    const state = typeof stateOrFen === 'string' ? parseFEN(stateOrFen) : stateOrFen;
    if (!state) return false;
    const pieces = [];
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const p = state.board[r][c];
        if (p && p.toLowerCase() !== 'k') {
          pieces.push({ p: p.toLowerCase(), sqColor: (r + c) % 2 });
        }
      }
    }
    if (pieces.length === 0) return true;
    if (pieces.length === 1 && (pieces[0].p === 'b' || pieces[0].p === 'n')) return true;
    if (pieces.length === 2 && pieces[0].p === 'b' && pieces[1].p === 'b' && pieces[0].sqColor === pieces[1].sqColor) {
      return true;
    }
    return false;
  }

  const api = {
    SOURCE_METADATA,
    START_FEN,
    START_PLACEMENT,
    parseFEN,
    validateStrictFEN,
    generateFEN,
    validateFEN,
    samePosition,
    positionKey4,
    boardToPlacement,
    sqToCoords,
    coordsToSq,
    isColor,
    isSquareAttacked,
    findKing,
    isInCheck,
    applyMoveToState,
    generateLegalMoves,
    generateLegalCapturesAndPromotions,
    hasAnyLegalMove,
    isLegalMove,
    moveToSAN,
    pvToSAN,
    makeMove,
    isCheckmate,
    isStalemate,
    isInsufficientMaterial,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  const ns = (global.__chessio = global.__chessio || { modules: {} });
  ns.chess = api;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis);
