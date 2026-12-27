// =============================================================================
// src/core/chess-rules.js — Chessio Zero-Dependency Chess Rules Core
// =============================================================================
// Self-contained ES6 classic-script chess position & rules module attached to
// window.__chessio.chess. Zero external dependencies, 100% offline.
//
// Capabilities:
//   - FEN parsing, validation, normalization & generation
//   - Full legal move generation (castling, en passant, promotions, check pins)
//   - UCI <-> SAN conversion with proper rank/file disambiguation & +/# suffixes
//   - Check, checkmate, stalemate, insufficient material, and 50-move checks
//   - Position comparison & move/position history tracking
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const START_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
  const FILES = 'abcdefgh';
  const KNIGHT_DELTAS = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
  const BISHOP_DIRS = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
  const ROOK_DIRS = [[-1, 0], [1, 0], [0, -1], [0, 1]];

  function isColor(piece, color) {
    if (!piece) return false;
    return color === 'w' ? piece === piece.toUpperCase() : piece === piece.toLowerCase();
  }

  function cloneBoard(board) {
    return board.map((r) => r.slice());
  }

  function sqToCoords(sq) {
    if (!sq || sq.length < 2) return null;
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
      for (let c = 0; c < 8; c++) {
        const p = board[r][c];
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
   * Parse and validate a FEN string into a structured position state object.
   * Returns null if invalid.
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
        } else if ('pnbrqkPNBRQK'.includes(ch)) {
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

  function isSquareAttacked(board, targetRow, targetCol, byColor) {
    const pawnDir = byColor === 'w' ? 1 : -1;
    const pawnChar = byColor === 'w' ? 'P' : 'p';
    for (const dc of [-1, 1]) {
      const r = targetRow + pawnDir;
      const c = targetCol + dc;
      if (r >= 0 && r < 8 && c >= 0 && c < 8 && board[r][c] === pawnChar) return true;
    }

    const knightChar = byColor === 'w' ? 'N' : 'n';
    for (const [dr, dc] of KNIGHT_DELTAS) {
      const r = targetRow + dr;
      const c = targetCol + dc;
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
    for (const [dr, dc] of BISHOP_DIRS) {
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
    for (const [dr, dc] of ROOK_DIRS) {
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
      for (let c = 0; c < 8; c++) {
        if (board[r][c] === k) return [r, c];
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

    // Update castling rights
    let castling = state.castling === '-' ? '' : state.castling;
    const strip = (ch) => { castling = castling.replace(ch, ''); };
    if (piece === 'K') { strip('K'); strip('Q'); }
    if (piece === 'k') { strip('k'); strip('q'); }
    if (fr === 7 && fc === 7) strip('K');
    if (fr === 7 && fc === 0) strip('Q');
    if (fr === 0 && fc === 7) strip('k');
    if (fr === 0 && fc === 0) strip('q');
    if (tr === 7 && tc === 7) strip('K');
    if (tr === 7 && tc === 0) strip('Q');
    if (tr === 0 && tc === 7) strip('k');
    if (tr === 0 && tc === 0) strip('q');
    if (!castling) castling = '-';

    // Update en passant square
    let ep = '-';
    if (piece.toLowerCase() === 'p' && Math.abs(tr - fr) === 2) {
      ep = coordsToSq((fr + tr) / 2, fc);
    }

    const isPawnOrCap = piece.toLowerCase() === 'p' || !!captured;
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

  function generateLegalMoves(stateOrFen) {
    const state = typeof stateOrFen === 'string' ? parseFEN(stateOrFen) : stateOrFen;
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
            } else {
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
            const nr = r + dr, nc = c + dc;
            if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8 && !isColor(board[nr][nc], turn)) {
              pushIfLegal(r, c, nr, nc);
            }
          }
        } else if (type === 'b' || type === 'r' || type === 'q') {
          const dirs = type === 'b' ? BISHOP_DIRS : type === 'r' ? ROOK_DIRS : BISHOP_DIRS.concat(ROOK_DIRS);
          for (const [dr, dc] of dirs) {
            let nr = r + dr, nc = c + dc;
            while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
              const t = board[nr][nc];
              if (!t) {
                pushIfLegal(r, c, nr, nc);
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
              const nr = r + dr, nc = c + dc;
              if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8 && !isColor(board[nr][nc], turn)) {
                pushIfLegal(r, c, nr, nc);
              }
            }
          }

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

    return moves;
  }

  function isLegalMove(stateOrFen, uciMove) {
    if (!uciMove || typeof uciMove !== 'string') return false;
    const norm = uciMove.trim().toLowerCase();
    const moves = generateLegalMoves(stateOrFen);
    return moves.some((m) => m.uci === norm);
  }

  function moveToSAN(stateOrFen, uciOrMove) {
    const state = typeof stateOrFen === 'string' ? parseFEN(stateOrFen) : stateOrFen;
    if (!state) return typeof uciOrMove === 'string' ? uciOrMove : '';

    const legal = generateLegalMoves(state);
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
      // Disambiguate if another piece of same type can move to the same target square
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
      const nextLegal = generateLegalMoves(next);
      san += nextLegal.length === 0 ? '#' : '+';
    }
    return san;
  }

  function pvToSAN(fen, pvMoves) {
    let state = parseFEN(fen);
    if (!state || !Array.isArray(pvMoves)) return [];

    const out = [];
    for (const uci of pvMoves) {
      const san = moveToSAN(state, uci);
      const legal = generateLegalMoves(state);
      const matched = legal.find((m) => m.uci === String(uci).toLowerCase());
      if (!matched) {
        out.push(uci);
        break;
      }
      out.push(san);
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
      move = legal.find((m) => normalizeSan(moveToSAN(state, m)) === targetSan);
    }
    if (!move) return null;

    const san = moveToSAN(state, move);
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
    return isInCheck(state.board, state.turn) && generateLegalMoves(state).length === 0;
  }

  function isStalemate(stateOrFen) {
    const state = typeof stateOrFen === 'string' ? parseFEN(stateOrFen) : stateOrFen;
    if (!state) return false;
    return !isInCheck(state.board, state.turn) && generateLegalMoves(state).length === 0;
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

  /**
   * Stateful Position History tracker (supports play, undo, reset, and position keys).
   */
  function createPositionHistory(initialFen = START_FEN) {
    let entries = [];

    function reset(fen = START_FEN) {
      const parsed = parseFEN(fen) ? generateFEN(parseFEN(fen)) : START_FEN;
      entries = [{ fen: parsed, uci: null, san: null }];
      return getCurrentFEN();
    }

    function pushMove(uciOrSan) {
      const cur = getCurrentFEN();
      const res = makeMove(cur, uciOrSan);
      if (!res) return null;
      entries.push({ fen: res.fen, uci: res.uci, san: res.san });
      return res;
    }

    function undo() {
      if (entries.length <= 1) return null;
      return entries.pop();
    }

    function getCurrentFEN() {
      return entries[entries.length - 1]?.fen || START_FEN;
    }

    function getHistory() {
      return entries.slice();
    }

    reset(initialFen);
    return { reset, pushMove, undo, getCurrentFEN, getHistory };
  }

  /**
   * Parse PGN movetext & headers into structured headers, startFEN, mainline moves,
   * comments, and top-level alternative variations from each move's fenBefore.
   */
  function parsePGN(pgnText, depthLevel = 0) {
    if (typeof pgnText !== 'string' || !pgnText.trim()) {
      return { ok: false, error: 'Empty PGN input', headers: {}, startFen: START_FEN, moves: [], finalFen: START_FEN, result: '*' };
    }

    const headers = {};
    const headerLines = [];
    const bodyLines = [];
    const tagRegex = /\[([A-Za-z0-9_]+)\s+"((?:[^"\\]|\\.)*)"\]/g;
    const rawLines = pgnText.replace(/\r\n/g, '\n').split('\n');
    let inHeaderSection = true;
    for (const line of rawLines) {
      const trimmed = line.trim();
      if (inHeaderSection && /^\s*(?:\[[A-Za-z0-9_]+\s+"(?:[^"\\]|\\.)*"\]\s*)+/.test(line)) {
        // Consume one or more consecutive [Key "Value"] tags from the start of the line
        let rest = line;
        while (true) {
          tagRegex.lastIndex = 0;
          const m = /^\s*\[([A-Za-z0-9_]+)\s+"((?:[^"\\]|\\.)*)"\]/.exec(rest);
          if (!m) break;
          headers[m[1]] = m[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
          headerLines.push(m[0]);
          rest = rest.slice(m[0].length);
        }
        if (rest.trim()) {
          inHeaderSection = false;
          bodyLines.push(rest);
        }
        continue;
      }
      if (trimmed) inHeaderSection = false;
      bodyLines.push(line);
    }
    let body = bodyLines.join('\n');

    let startFen = START_FEN;
    if (headers.FEN) {
      const parsedHeaderFen = parseFEN(headers.FEN);
      if (!parsedHeaderFen) {
        return { ok: false, error: 'Invalid FEN tag in PGN header', headers, startFen: START_FEN, moves: [], finalFen: START_FEN, result: headers.Result || '*' };
      }
      startFen = generateFEN(parsedHeaderFen);
    }

    // Tokenize mainline moves, {comments}, ; line comments, $NAGs, and balanced (...) variations
    const tokens = [];
    let i = 0;
    const len = body.length;
    while (i < len) {
      const ch = body[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === '{') {
        const start = i + 1;
        i++;
        while (i < len && body[i] !== '}') i++;
        const commentText = body.slice(start, i).trim();
        if (i < len && body[i] === '}') i++;
        if (commentText) tokens.push({ type: 'comment', text: commentText });
        continue;
      }
      if (ch === ';') {
        const start = i + 1;
        while (i < len && body[i] !== '\n') i++;
        const commentText = body.slice(start, i).trim();
        if (commentText) tokens.push({ type: 'comment', text: commentText });
        continue;
      }
      if (ch === '(') {
        const start = i + 1;
        let pDepth = 1;
        let inBrace = false;
        i++;
        while (i < len && pDepth > 0) {
          const c = body[i];
          if (inBrace) {
            if (c === '}') inBrace = false;
          } else if (c === '{') {
            inBrace = true;
          } else if (c === '(') {
            pDepth++;
          } else if (c === ')') {
            pDepth--;
          }
          i++;
        }
        const rawVar = body.slice(start, pDepth === 0 ? i - 1 : i).trim();
        if (rawVar) tokens.push({ type: 'variation', raw: rawVar });
        continue;
      }
      if (ch === ')') {
        i++;
        continue;
      }
      const start = i;
      while (i < len && !/[\s{}();]/.test(body[i])) i++;
      const word = body.slice(start, i);
      if (word) tokens.push({ type: 'word', text: word });
    }

    const RESULTS = new Set(['1-0', '0-1', '1/2-1/2', '*']);
    let result = headers.Result || '*';
    const moves = [];
    let curFen = startFen;
    let pendingComment = null;

    for (let idx = 0; idx < tokens.length; idx++) {
      const tk = tokens[idx];
      if (tk.type === 'comment') {
        if (moves.length > 0 && tokens[idx - 1]?.type === 'word') {
          const prev = moves[moves.length - 1];
          prev.comment = prev.comment ? `${prev.comment} ${tk.text}` : tk.text;
        } else {
          pendingComment = pendingComment ? `${pendingComment} ${tk.text}` : tk.text;
        }
        continue;
      }
      if (tk.type === 'variation') {
        if (moves.length > 0 && depthLevel < 2) {
          const anchorMove = moves[moves.length - 1];
          const varParsed = parsePGN(`[SetUp "1"]\n[FEN "${anchorMove.fenBefore}"]\n\n${tk.raw}`, depthLevel + 1);
          anchorMove.variations = anchorMove.variations || [];
          anchorMove.variations.push({
            raw: tk.raw,
            ok: !!(varParsed && varParsed.moves && varParsed.moves.length > 0),
            moves: varParsed && Array.isArray(varParsed.moves) ? varParsed.moves : [],
          });
        }
        continue;
      }

      // Split concatenated move number+SAN like "1.e4" or "12...Nc6" safely
      const expanded = tk.text.replace(/\$\d+/g, '').replace(/^(\d+)\.+/, '').trim();
      if (!expanded || /^\d+\.*$/.test(tk.text) || /^\.{2,}$/.test(expanded)) continue;
      if (RESULTS.has(expanded)) {
        result = expanded;
        break;
      }

      const curState = parseFEN(curFen);
      const played = makeMove(curState, expanded);
      if (!played) {
        return {
          ok: false,
          error: `Illegal or unrecognized move "${expanded}" at ply ${moves.length + 1}`,
          headers,
          startFen,
          moves,
          finalFen: curFen,
          result,
        };
      }

      const moveEntry = {
        ply: moves.length + 1,
        fullmove: curState.fullmove,
        color: curState.turn === 'w' ? 'white' : 'black',
        san: played.san,
        uci: played.uci,
        from: played.move.from,
        to: played.move.to,
        captured: played.move.captured || null,
        isCastle: played.move.isCastle || null,
        promo: played.move.promo || null,
        fenBefore: curFen,
        fenAfter: played.fen,
      };
      if (pendingComment) {
        moveEntry.comment = pendingComment;
        pendingComment = null;
      }
      moves.push(moveEntry);
      curFen = played.fen;
    }

    return {
      ok: true,
      error: null,
      headers,
      startFen,
      moves,
      finalFen: curFen,
      result,
    };
  }

  /**
   * Parse multi-game PGN text into an ordered list of parsed games.
   */
  function parseMultiPGN(pgnText) {
    if (typeof pgnText !== 'string' || !pgnText.trim()) {
      return { ok: false, error: 'Empty PGN input', games: [], total: 0 };
    }
    const lines = pgnText.replace(/\r\n/g, '\n').split('\n');
    const chunks = [];
    let cur = [];
    let sawMovetext = false;

    for (const line of lines) {
      const trimmed = line.trim();
      const isHeader = /^(?:\s*\[[A-Za-z0-9_]+\s+"(?:[^"\\]|\\.)*"\]\s*)+$/.test(trimmed);
      if (isHeader && sawMovetext && cur.length > 0) {
        chunks.push(cur.join('\n').trim());
        cur = [line];
        sawMovetext = false;
        continue;
      }
      if (!isHeader && trimmed) {
        sawMovetext = true;
      }
      cur.push(line);
    }
    if (cur.length > 0 && cur.join('\n').trim()) {
      chunks.push(cur.join('\n').trim());
    }

    const games = chunks.map((chunk, idx) => {
      const parsed = parsePGN(chunk);
      const h = parsed.headers || {};
      const w = h.White || 'White';
      const b = h.Black || 'Black';
      const res = parsed.result || h.Result || '*';
      return {
        index: idx,
        title: h.Event && h.Event !== '?' ? `${w} vs ${b} (${res})` : `${w} vs ${b} (${res})`,
        rawPgn: chunk,
        ...parsed,
      };
    });

    const validCount = games.filter((g) => g.ok || g.moves.length > 0).length;
    return {
      ok: validCount > 0,
      error: validCount > 0 ? null : (games[0]?.error || 'No valid games found in PGN.'),
      games,
      total: games.length,
    };
  }

  /**
   * Export structured headers + move sequence + optional variations/comments + optional start FEN to PGN.
   */
  function formatVarTokens(moves, startFen) {
    const parts = [];
    let state = parseFEN(startFen);
    let needEllipsis = state && state.turn === 'b';
    for (const mv of moves) {
      const san = typeof mv === 'string' ? mv : (mv.san || moveToSAN(state, mv.uci));
      if (!san || !state) break;
      const moveNum = state.fullmove || 1;
      if (state.turn === 'w') {
        parts.push(`${moveNum}. ${san}`);
        needEllipsis = false;
      } else {
        if (needEllipsis || parts.length === 0) {
          parts.push(`${moveNum}... ${san}`);
          needEllipsis = false;
        } else {
          parts.push(san);
        }
      }
      if (mv && mv.comment) {
        parts.push(`{${String(mv.comment).replace(/[{}]/g, '')}}`);
        needEllipsis = state.turn === 'w';
      }
      if (mv && Array.isArray(mv.variations)) {
        for (const v of mv.variations) {
          if (v && Array.isArray(v.moves) && v.moves.length > 0) {
            parts.push(`(${formatVarTokens(v.moves, mv.fenBefore || generateFEN(state))})`);
            needEllipsis = state.turn === 'w';
          } else if (v && typeof v.raw === 'string' && v.raw.trim()) {
            parts.push(`(${v.raw.trim()})`);
            needEllipsis = state.turn === 'w';
          }
        }
      }
      const next = makeMove(state, san);
      if (!next) break;
      state = next.state;
    }
    return parts.join(' ');
  }

  function exportPGN(options = {}) {
    const startFen = options.startFen && parseFEN(options.startFen) ? generateFEN(parseFEN(options.startFen)) : START_FEN;
    const moves = Array.isArray(options.moves) ? options.moves : [];
    const result = options.result || (options.headers && options.headers.Result) || '*';
    const today = new Date();
    const defaultDate = `${today.getUTCFullYear()}.${String(today.getUTCMonth() + 1).padStart(2, '0')}.${String(today.getUTCDate()).padStart(2, '0')}`;
    const headers = {
      Event: (options.headers && options.headers.Event) || 'Chessio Analysis',
      Site: (options.headers && options.headers.Site) || 'Chessio 2.0',
      Date: (options.headers && options.headers.Date) || defaultDate,
      White: (options.headers && options.headers.White) || 'White',
      Black: (options.headers && options.headers.Black) || 'Black',
      Result: result,
      ...(options.headers || {}),
    };
    headers.Result = result;

    const lines = [];
    for (const [k, v] of Object.entries(headers)) {
      if (k === 'FEN' || k === 'SetUp' || v == null || v === '') continue;
      lines.push(`[${k} "${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`);
    }
    if (!samePosition(startFen, START_FEN, false)) {
      lines.push('[SetUp "1"]');
      lines.push(`[FEN "${startFen}"]`);
    }

    const bodyText = formatVarTokens(moves, startFen);
    const fullBody = bodyText ? `${bodyText} ${result}` : result;
    return `${lines.join('\n')}\n\n${fullBody}`;
  }

  ns.chess = {
    START_FEN,
    START_PLACEMENT,
    parseFEN,
    generateFEN,
    validateFEN,
    samePosition,
    boardToPlacement,
    sqToCoords,
    coordsToSq,
    isColor,
    isSquareAttacked,
    isInCheck,
    generateLegalMoves,
    isLegalMove,
    moveToSAN,
    pvToSAN,
    makeMove,
    isCheckmate,
    isStalemate,
    isInsufficientMaterial,
    parsePGN,
    parseMultiPGN,
    exportPGN,
    createPositionHistory,
  };
})(typeof window !== 'undefined' ? window : globalThis);
