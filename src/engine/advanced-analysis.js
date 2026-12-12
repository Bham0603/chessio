// =============================================================================
// src/engine/advanced-analysis.js — Chessio Advanced Analysis Core
// =============================================================================
// Exposed on window.__chessio.analysis.
// Provides:
//   - Position analysis LRU cache (avoids duplicate Stockfish searches)
//   - Curated offline ECO Opening identification & Phase classification
//   - Opening, Middlegame, and Endgame structural insights (passed pawns,
//     development, center control, king activity, endgame classification)
//   - Move-by-move accuracy, ACPL, move classification & Evaluation Graph data
//   - Variation Exploration history tree & Position Comparison helper
// Zero external dependencies; 100% offline.
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  const PIECE_CP = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };

  // Compact offline ECO opening book matched longest-prefix first by SAN sequence
  const OPENING_BOOK = [
    { eco: 'C65', name: 'Ruy Lopez: Berlin Defense', moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'Nf6'] },
    { eco: 'C70', name: 'Ruy Lopez: Morphy Defense', moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6'] },
    { eco: 'C60', name: 'Ruy Lopez (Spanish Opening)', moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5'] },
    { eco: 'C55', name: 'Italian Game: Two Knights Defense', moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6'] },
    { eco: 'C53', name: 'Italian Game: Giuoco Piano', moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5'] },
    { eco: 'C50', name: 'Italian Game', moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4'] },
    { eco: 'C45', name: 'Scotch Game', moves: ['e4', 'e5', 'Nf3', 'Nc6', 'd4'] },
    { eco: 'C42', name: 'Petrov Defense', moves: ['e4', 'e5', 'Nf3', 'Nf6'] },
    { eco: 'C41', name: 'Philidor Defense', moves: ['e4', 'e5', 'Nf3', 'd6'] },
    { eco: 'C30', name: "King's Gambit", moves: ['e4', 'e5', 'f4'] },
    { eco: 'C25', name: 'Vienna Game', moves: ['e4', 'e5', 'Nc3'] },
    { eco: 'C20', name: "King's Pawn Game", moves: ['e4', 'e5'] },
    { eco: 'B90', name: 'Sicilian Defense: Najdorf', moves: ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6'] },
    { eco: 'B70', name: 'Sicilian Defense: Dragon', moves: ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'g6'] },
    { eco: 'B33', name: 'Sicilian Defense: Sveshnikov', moves: ['e4', 'c5', 'Nf3', 'Nc6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'e5'] },
    { eco: 'B22', name: 'Sicilian Defense: Alapin', moves: ['e4', 'c5', 'c3'] },
    { eco: 'B23', name: 'Sicilian Defense: Closed', moves: ['e4', 'c5', 'Nc3'] },
    { eco: 'B20', name: 'Sicilian Defense', moves: ['e4', 'c5'] },
    { eco: 'C02', name: 'French Defense: Advance Variation', moves: ['e4', 'e6', 'd4', 'd5', 'e5'] },
    { eco: 'C00', name: 'French Defense', moves: ['e4', 'e6'] },
    { eco: 'B12', name: 'Caro-Kann Defense: Advance', moves: ['e4', 'c6', 'd4', 'd5', 'e5'] },
    { eco: 'B10', name: 'Caro-Kann Defense', moves: ['e4', 'c6'] },
    { eco: 'B01', name: 'Scandinavian Defense', moves: ['e4', 'd5'] },
    { eco: 'B07', name: 'Pirc Defense', moves: ['e4', 'd6', 'd4', 'Nf6'] },
    { eco: 'B02', name: "Alekhine's Defense", moves: ['e4', 'Nf6'] },
    { eco: 'D30', name: "Queen's Gambit Declined", moves: ['d4', 'd5', 'c4', 'e6'] },
    { eco: 'D10', name: 'Slav Defense', moves: ['d4', 'd5', 'c4', 'c6'] },
    { eco: 'D20', name: "Queen's Gambit Accepted", moves: ['d4', 'd5', 'c4', 'dxc4'] },
    { eco: 'D06', name: "Queen's Gambit", moves: ['d4', 'd5', 'c4'] },
    { eco: 'D02', name: 'London System', moves: ['d4', 'd5', 'Nf3', 'Nf6', 'Bf4'] },
    { eco: 'D00', name: 'London System', moves: ['d4', 'd5', 'Bf4'] },
    { eco: 'E60', name: "King's Indian Defense", moves: ['d4', 'Nf6', 'c4', 'g6', 'Nc3', 'Bg7'] },
    { eco: 'D80', name: 'Grunfeld Defense', moves: ['d4', 'Nf6', 'c4', 'g6', 'Nc3', 'd5'] },
    { eco: 'E20', name: 'Nimzo-Indian Defense', moves: ['d4', 'Nf6', 'c4', 'e6', 'Nc3', 'Bb4'] },
    { eco: 'E12', name: "Queen's Indian Defense", moves: ['d4', 'Nf6', 'c4', 'e6', 'Nf3', 'b6'] },
    { eco: 'A57', name: 'Benko Gambit', moves: ['d4', 'Nf6', 'c4', 'c5', 'd5', 'b5'] },
    { eco: 'A80', name: 'Dutch Defense', moves: ['d4', 'f5'] },
    { eco: 'A45', name: 'Indian Defense', moves: ['d4', 'Nf6'] },
    { eco: 'A40', name: "Queen's Pawn Opening", moves: ['d4'] },
    { eco: 'A20', name: 'English Opening: Reversed Sicilian', moves: ['c4', 'e5'] },
    { eco: 'A10', name: 'English Opening', moves: ['c4'] },
    { eco: 'A04', name: 'Reti Opening', moves: ['Nf3', 'd5', 'c4'] },
    { eco: 'A06', name: 'Reti Opening', moves: ['Nf3'] },
    { eco: 'A00', name: 'Bird Opening', moves: ['f4'] },
  ];

  // Fallback FEN placement signatures -> opening name (when no move list is available)
  const OPENING_FENS = {
    'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b': { eco: 'B00', name: "King's Pawn Opening (1. e4)" },
    'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b': { eco: 'A40', name: "Queen's Pawn Opening (1. d4)" },
    'rnbqkbnr/pppppppp/8/8/2P5/8/PP1PPPPP/RNBQKBNR b': { eco: 'A10', name: 'English Opening (1. c4)' },
    'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b': { eco: 'C40', name: "King's Knight Opening" },
    'r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R b': { eco: 'C60', name: 'Ruy Lopez' },
    'r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R b': { eco: 'C50', name: 'Italian Game' },
    'rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w': { eco: 'B20', name: 'Sicilian Defense' },
    'rnbqkbnr/pppp1ppp/4p3/8/4P3/8/PPPP1PPP/RNBQKBNR w': { eco: 'C00', name: 'French Defense' },
    'rnbqkbnr/pp1ppppp/2p5/8/4P3/8/PPPP1PPP/RNBQKBNR w': { eco: 'B10', name: 'Caro-Kann Defense' },
    'rnbqkbnr/ppp1pppp/8/3p4/2PP4/8/PP2PPPP/RNBQKBNR b': { eco: 'D06', name: "Queen's Gambit" },
  };

  function positionCoreKey(fen) {
    if (!fen || typeof fen !== 'string') return '';
    const parts = fen.trim().split(/\s+/);
    return `${parts[0] || ''} ${parts[1] || 'w'} ${parts[2] || '-'} ${parts[3] || '-'}`;
  }

  function normalizeCacheKey(fen, opts = {}) {
    const core = positionCoreKey(fen);
    const elo = opts.elo || 3600;
    const depth = opts.depth || 18;
    const multiPV = opts.multiPV || 3;
    return `${core}|${elo}|${depth}|${multiPV}`;
  }

  /**
   * Bounded LRU evaluation cache avoiding duplicate Stockfish searches.
   */
  function createEvalCache(maxEntries = 128) {
    const map = new Map();

    function getExact(fen, opts = {}) {
      const key = normalizeCacheKey(fen, opts);
      if (!map.has(key)) return null;
      const val = map.get(key);
      map.delete(key);
      map.set(key, val);
      return val;
    }

    function lookupBestAvailable(fen, opts = {}) {
      const exact = getExact(fen, opts);
      if (exact) return exact;

      const core = positionCoreKey(fen);
      const reqElo = opts.elo || 3600;
      const minDepth = opts.depth || 18;
      const minMultiPV = opts.multiPV || 3;

      let best = null;
      for (const [, entry] of map) {
        if (entry.core !== core) continue;
        if (entry.elo !== reqElo) continue;
        if (entry.depth >= minDepth && entry.multiPV >= minMultiPV) {
          if (!best || entry.depth > best.depth) {
            best = entry;
          }
        }
      }
      return best;
    }

    function getByFenAny(fen) {
      const core = positionCoreKey(fen);
      let best = null;
      for (const [, entry] of map) {
        if (entry.core !== core) continue;
        if (!best || entry.depth > best.depth) best = entry;
      }
      return best;
    }

    function set(fen, opts = {}, result) {
      if (!fen || !result) return;
      const core = positionCoreKey(fen);
      const entry = {
        core,
        elo: opts.elo || 3600,
        depth: opts.depth || (result.lines?.[0]?.depth) || 18,
        multiPV: opts.multiPV || result.multiPV || (result.lines ? result.lines.length : 3),
        result,
        timestamp: Date.now(),
      };
      const key = normalizeCacheKey(fen, entry);
      if (map.has(key)) map.delete(key);
      map.set(key, entry);
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
    }

    function clear() {
      map.clear();
    }

    return {
      getExact,
      lookupBestAvailable,
      getByFenAny,
      set,
      clear,
      size: () => map.size,
    };
  }

  /**
   * Identify ECO opening from SAN sequence prefix (longest match) or fallback FEN.
   */
  function identifyOpening(moves = [], fen = null) {
    const cleanSans = Array.isArray(moves)
      ? moves.map((m) => String(typeof m === 'string' ? m : (m.san || '')).replace(/[+#!?]+$/g, ''))
      : [];

    if (cleanSans.length > 0) {
      let bestMatch = null;
      for (const entry of OPENING_BOOK) {
        if (entry.moves.length > cleanSans.length) continue;
        let allMatch = true;
        for (let i = 0; i < entry.moves.length; i++) {
          if (cleanSans[i] !== entry.moves[i]) {
            allMatch = false;
            break;
          }
        }
        if (allMatch && (!bestMatch || entry.moves.length > bestMatch.moves.length)) {
          bestMatch = entry;
        }
      }
      if (bestMatch) {
        return {
          eco: bestMatch.eco,
          name: bestMatch.name,
          plyMatched: bestMatch.moves.length,
        };
      }
    }

    if (fen) {
      const parts = fen.trim().split(/\s+/);
      const shortKey = `${parts[0] || ''} ${parts[1] || 'w'}`;
      if (OPENING_FENS[shortKey]) {
        return { ...OPENING_FENS[shortKey], plyMatched: 0 };
      }
    }
    return null;
  }

  /**
   * Compute material distribution & phase ('opening' | 'middlegame' | 'endgame').
   */
  function classifyGamePhase(fen) {
    const chess = ns.chess;
    const state = chess ? chess.parseFEN(fen) : null;
    if (!state) return null;

    const counts = {
      w: { p: 0, n: 0, b: 0, r: 0, q: 0, minorBishopsDark: false, minorBishopsLight: false },
      b: { p: 0, n: 0, b: 0, r: 0, q: 0, minorBishopsDark: false, minorBishopsLight: false },
    };

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const ch = state.board[r][c];
        if (!ch) continue;
        const side = ch === ch.toUpperCase() ? 'w' : 'b';
        const t = ch.toLowerCase();
        if (t !== 'k' && counts[side][t] !== undefined) {
          counts[side][t]++;
          if (t === 'b') {
            if ((r + c) % 2 === 0) counts[side].minorBishopsLight = true;
            else counts[side].minorBishopsDark = true;
          }
        }
      }
    }

    const nonPawnWhite = counts.w.n * 320 + counts.w.b * 330 + counts.w.r * 500 + counts.w.q * 900;
    const nonPawnBlack = counts.b.n * 320 + counts.b.b * 330 + counts.b.r * 500 + counts.b.q * 900;
    const totalWhite = nonPawnWhite + counts.w.p * 100;
    const totalBlack = nonPawnBlack + counts.b.p * 100;
    const queensTotal = counts.w.q + counts.b.q;

    let phase = 'middlegame';
    if (
      (nonPawnWhite <= 1300 && nonPawnBlack <= 1300) ||
      (queensTotal === 0 && nonPawnWhite + nonPawnBlack <= 2000)
    ) {
      phase = 'endgame';
    } else if (state.fullmove <= 10 && queensTotal === 2 && nonPawnWhite >= 2400 && nonPawnBlack >= 2400) {
      // Count undeveloped minor pieces on back rank
      let backMinors = 0;
      for (const c of [1, 2, 5, 6]) {
        const wp = state.board[7][c];
        const bp = state.board[0][c];
        if (wp === 'N' || wp === 'B') backMinors++;
        if (bp === 'n' || bp === 'b') backMinors++;
      }
      if (backMinors >= 3) phase = 'opening';
    }

    return {
      phase,
      counts,
      nonPawnWhite,
      nonPawnBlack,
      materialDiffCp: totalWhite - totalBlack,
    };
  }

  /**
   * Detect endgame category + positional insights (passed pawns, development, king activity, etc.).
   */
  function analyzePositionalInsights(fen, historyMoves = []) {
    const chess = ns.chess;
    const state = chess ? chess.parseFEN(fen) : null;
    if (!state) return null;

    const phaseInfo = classifyGamePhase(fen);
    const opening = identifyOpening(historyMoves, fen);
    const board = state.board;
    const insights = [];

    // Passed, isolated & doubled pawns
    const passed = { white: [], black: [] };
    const pawnsByFile = { w: Array(8).fill(0), b: Array(8).fill(0) };

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const ch = board[r][c];
        if (ch === 'P') pawnsByFile.w[c]++;
        else if (ch === 'p') pawnsByFile.b[c]++;
      }
    }

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const ch = board[r][c];
        if (ch !== 'P' && ch !== 'p') continue;
        const isW = ch === 'P';
        const sq = chess.coordsToSq(r, c);
        let isPassed = true;
        for (let rr = isW ? r - 1 : r + 1; isW ? rr >= 0 : rr < 8; rr += isW ? -1 : 1) {
          for (const dc of [-1, 0, 1]) {
            const nc = c + dc;
            if (nc >= 0 && nc < 8 && board[rr][nc] === (isW ? 'p' : 'P')) {
              isPassed = false;
              break;
            }
          }
          if (!isPassed) break;
        }
        if (isPassed) passed[isW ? 'white' : 'black'].push(sq);
      }
    }

    let isolatedW = 0, isolatedB = 0, doubledW = 0, doubledB = 0;
    for (let c = 0; c < 8; c++) {
      if (pawnsByFile.w[c] > 1) doubledW += pawnsByFile.w[c] - 1;
      if (pawnsByFile.b[c] > 1) doubledB += pawnsByFile.b[c] - 1;
      if (pawnsByFile.w[c] > 0 && !(c > 0 && pawnsByFile.w[c - 1]) && !(c < 7 && pawnsByFile.w[c + 1])) {
        isolatedW += pawnsByFile.w[c];
      }
      if (pawnsByFile.b[c] > 0 && !(c > 0 && pawnsByFile.b[c - 1]) && !(c < 7 && pawnsByFile.b[c + 1])) {
        isolatedB += pawnsByFile.b[c];
      }
    }

    // Center occupancy & control
    let wCenter = 0, bCenter = 0;
    for (const [r, c] of [[3, 3], [3, 4], [4, 3], [4, 4]]) {
      const p = board[r][c];
      if (p && p === p.toUpperCase()) wCenter++;
      else if (p && p === p.toLowerCase()) bCenter++;
      if (chess.isSquareAttacked(board, r, c, 'w')) wCenter++;
      if (chess.isSquareAttacked(board, r, c, 'b')) bCenter++;
    }

    // Minor piece development (off starting rank)
    let wMinorsHome = 0, bMinorsHome = 0;
    for (const c of [1, 2, 5, 6]) {
      if (board[7][c] === 'N' || board[7][c] === 'B') wMinorsHome++;
      if (board[0][c] === 'n' || board[0][c] === 'b') bMinorsHome++;
    }
    const wDev = Math.max(0, 4 - wMinorsHome);
    const bDev = Math.max(0, 4 - bMinorsHome);

    // King locations & centralization
    let wkPos = null, bkPos = null;
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (board[r][c] === 'K') wkPos = [r, c];
        if (board[r][c] === 'k') bkPos = [r, c];
      }
    }
    const centerDist = (pos) => pos ? Math.abs(pos[0] - 3.5) + Math.abs(pos[1] - 3.5) : 7;
    const wkCastled = !!(wkPos && wkPos[0] === 7 && (wkPos[1] >= 6 || wkPos[1] <= 2));
    const bkCastled = !!(bkPos && bkPos[0] === 0 && (bkPos[1] >= 6 || bkPos[1] <= 2));

    // Endgame archetype classification
    let endgameType = null;
    if (phaseInfo.phase === 'endgame') {
      const { w, b } = phaseInfo.counts;
      const totalMinors = w.n + w.b + b.n + b.b;
      const totalRooks = w.r + b.r;
      const totalQueens = w.q + b.q;
      if (chess.isInsufficientMaterial(state)) {
        endgameType = 'Insufficient Material Draw';
      } else if (totalQueens === 0 && totalRooks === 0 && totalMinors === 0) {
        endgameType = 'King & Pawn Endgame';
      } else if (totalQueens === 0 && totalRooks > 0 && totalMinors === 0) {
        endgameType = 'Rook Endgame';
      } else if (totalQueens === 0 && totalRooks === 0 && w.b === 1 && b.b === 1 && w.n === 0 && b.n === 0) {
        const oppColors = (w.minorBishopsLight && b.minorBishopsDark) || (w.minorBishopsDark && b.minorBishopsLight);
        endgameType = oppColors ? 'Opposite-Colored Bishops' : 'Same-Colored Bishops';
      } else if (totalQueens > 0 && totalRooks === 0 && totalMinors === 0) {
        endgameType = 'Queen Endgame';
      } else if (totalQueens === 0 && totalRooks === 0) {
        endgameType = 'Minor Piece Endgame';
      } else {
        endgameType = 'Rook & Piece Endgame';
      }
    }

    // Build grounded factual insights
    if (phaseInfo.materialDiffCp !== 0) {
      const ahead = phaseInfo.materialDiffCp > 0 ? 'White' : 'Black';
      insights.push(`Material: ${ahead} leads by +${(Math.abs(phaseInfo.materialDiffCp) / 100).toFixed(1)} pawns.`);
    } else {
      insights.push('Material is numerically balanced.');
    }

    if (phaseInfo.phase === 'opening') {
      insights.push(`Development: White ${wDev}/4 · Black ${bDev}/4 minor pieces off home rank.`);
      insights.push(`King safety: White ${wkCastled ? 'castled' : 'king central/un-castled'}, Black ${bkCastled ? 'castled' : 'king central/un-castled'}.`);
      insights.push(`Center control index: White ${wCenter} vs Black ${bCenter}.`);
    } else if (phaseInfo.phase === 'endgame') {
      const wkC = centerDist(wkPos);
      const bkC = centerDist(bkPos);
      const activeKing = Math.abs(wkC - bkC) < 0.8 ? 'Kings are similarly centralized' : (wkC < bkC ? 'White king is more centralized' : 'Black king is more centralized');
      insights.push(`${endgameType}: ${activeKing}.`);
      if (passed.white.length || passed.black.length) {
        const parts = [];
        if (passed.white.length) parts.push(`White (${passed.white.join(', ')})`);
        if (passed.black.length) parts.push(`Black (${passed.black.join(', ')})`);
        insights.push(`Passed pawns: ${parts.join(' · ')}.`);
      } else {
        insights.push('No passed pawns yet — look for pawn breaks or king infiltration.');
      }
    } else {
      if (passed.white.length || passed.black.length) {
        const parts = [];
        if (passed.white.length) parts.push(`W: ${passed.white.join(', ')}`);
        if (passed.black.length) parts.push(`B: ${passed.black.join(', ')}`);
        insights.push(`Passed pawns: ${parts.join(' | ')}.`);
      } else {
        insights.push(`Center activity: White ${wCenter} vs Black ${bCenter}.`);
      }
      if (isolatedW || isolatedB || doubledW || doubledB) {
        insights.push(`Pawn structure weaknesses — White (iso ${isolatedW}, dbl ${doubledW}) · Black (iso ${isolatedB}, dbl ${doubledB}).`);
      } else {
        insights.push(`Kings: White ${wkCastled ? 'castled' : 'uncastled'} · Black ${bkCastled ? 'castled' : 'uncastled'}.`);
      }
    }

    return {
      phase: phaseInfo.phase,
      phaseLabel: phaseInfo.phase.charAt(0).toUpperCase() + phaseInfo.phase.slice(1),
      endgameType,
      opening,
      materialDiffCp: phaseInfo.materialDiffCp,
      passedPawns: passed,
      development: { white: wDev, black: bDev },
      kingCastled: { white: wkCastled, black: bkCastled },
      insights: insights.slice(0, 4),
    };
  }

  function resolveTerminalScore(fen) {
    const chess = ns.chess;
    if (!chess || !fen) return null;
    const state = chess.parseFEN(fen);
    if (!state) return null;
    if (chess.isCheckmate(state)) {
      return {
        type: 'mate',
        value: 0,
        winner: state.turn === 'b' ? 'white' : 'black',
      };
    }
    if (chess.isStalemate(state) || chess.isInsufficientMaterial(state)) {
      return { type: 'cp', value: 0, draw: true };
    }
    return null;
  }

  function scoreToWhiteCP(score) {
    if (!score || typeof score.value !== 'number') return 0;
    if (score.type === 'mate') {
      if (score.value === 0) {
        if (score.winner === 'white') return 10000;
        if (score.winner === 'black') return -10000;
        return Object.is(score.value, -0) ? -10000 : 0;
      }
      if (score.value > 0) return 10000 - Math.min(99, score.value) * 20;
      if (score.value < 0) return -10000 - Math.max(-99, score.value) * 20;
      return 0;
    }
    return score.value;
  }

  function scoreToMoverCP(whiteScore, moverColor) {
    const sign = moverColor === 'black' || moverColor === 'b' ? -1 : 1;
    if (whiteScore && whiteScore.type === 'mate' && whiteScore.value === 0 && whiteScore.winner) {
      return scoreToWhiteCP(whiteScore) * sign;
    }
    if (ns.suggestions && typeof ns.suggestions.scoreToMoverCP === 'function') {
      return ns.suggestions.scoreToMoverCP(whiteScore, moverColor === 'black' || moverColor === 'b' ? 'b' : 'w');
    }
    return scoreToWhiteCP(whiteScore) * sign;
  }

  function formatEvalText(score) {
    if (!score || typeof score.value !== 'number') return '—';
    if (score.type === 'mate') {
      if (score.value === 0) {
        if (score.winner === 'white') return '+M0';
        if (score.winner === 'black') return '-M0';
        return '#';
      }
      return `${score.value >= 0 ? '+' : '-'}M${Math.abs(score.value)}`;
    }
    const p = score.value / 100;
    return `${p >= 0 ? '+' : ''}${p.toFixed(1)}`;
  }

  /**
   * Classify a played move by comparing best position eval before vs position eval after.
   */
  function classifyMoveQuality(evalBefore, evalAfter, moverColor, playedUci = null, bestMoveBefore = null) {
    const beforeMoverCP = scoreToMoverCP(evalBefore, moverColor);
    const afterMoverCP = scoreToMoverCP(evalAfter, moverColor);
    const cpLoss = Math.max(0, Math.round(beforeMoverCP - afterMoverCP));

    const normPlayed = playedUci ? playedUci.toLowerCase() : null;
    const normBest = bestMoveBefore ? bestMoveBefore.toLowerCase() : null;
    const matchedEngineTop = !!(normPlayed && normBest && normPlayed === normBest);

    const missedForcedMate =
      evalBefore &&
      evalBefore.type === 'mate' &&
      scoreToMoverCP(evalBefore, moverColor) > 5000 &&
      (!evalAfter || evalAfter.type !== 'mate' || scoreToMoverCP(evalAfter, moverColor) < 0);

    if (matchedEngineTop || cpLoss <= 12) {
      return { key: 'best', label: 'Best', symbol: '★', tone: 'best', cpLoss };
    }
    if (missedForcedMate || cpLoss > 260) {
      return { key: 'blunder', label: 'Blunder', symbol: '??', tone: 'blunder', cpLoss };
    }
    if (cpLoss <= 30) {
      return { key: 'excellent', label: 'Excellent', symbol: '!', tone: 'strong', cpLoss };
    }
    if (cpLoss <= 60) {
      return { key: 'good', label: 'Good', symbol: '', tone: 'good', cpLoss };
    }
    if (cpLoss <= 130) {
      return { key: 'inaccuracy', label: 'Inaccuracy', symbol: '?!', tone: 'warn', cpLoss };
    }
    return { key: 'mistake', label: 'Mistake', symbol: '?', tone: 'warn', cpLoss };
  }

  function accuracyFromACPL(acpl) {
    if (acpl == null) return null;
    const raw = 103.1668 * Math.exp(-0.04354 * Math.min(300, Math.max(0, acpl))) - 3.1669;
    return Math.round(Math.max(0, Math.min(100, raw)));
  }

  /**
   * Compute move-by-move evaluations, ACPL, accuracy %, critical swings & graph data.
   */
  function computeGameSummary(startFen, moves = [], evalLookupFn) {
    const lookup = (fen) => (typeof evalLookupFn === 'function' ? evalLookupFn(fen) : null);
    const startEntry = lookup(startFen);
    const startScore = startEntry?.lines?.[0]?.score || null;

    const points = [
      {
        ply: 0,
        san: 'Start',
        color: null,
        fen: startFen,
        score: startScore,
        whiteCP: startScore ? Math.max(-800, Math.min(800, scoreToWhiteCP(startScore))) : 0,
        evalText: formatEvalText(startScore),
        classification: null,
        evaluated: !!startScore,
      },
    ];

    const whiteLosses = [];
    const blackLosses = [];
    const whiteCounts = { best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 };
    const blackCounts = { best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 };
    const analyzedMoves = [];
    const criticalMoments = [];

    for (let i = 0; i < moves.length; i++) {
      const mv = moves[i];
      const beforeRes = lookup(mv.fenBefore);
      const afterRes = lookup(mv.fenAfter);
      const beforeScore = beforeRes?.lines?.[0]?.score || null;
      let afterScore = afterRes?.lines?.[0]?.score || null;
      const terminalAfter = resolveTerminalScore(mv.fenAfter);
      if (terminalAfter && (!afterScore || (afterScore.type === 'mate' && afterScore.value === 0 && !afterScore.winner))) {
        afterScore = terminalAfter;
      }
      const bestMoveBefore = beforeRes?.bestMove || beforeRes?.lines?.[0]?.pv?.[0] || null;

      let classification = null;
      if (beforeScore && afterScore) {
        classification = classifyMoveQuality(beforeScore, afterScore, mv.color, mv.uci, bestMoveBefore);
        if (mv.color === 'white') {
          whiteLosses.push(classification.cpLoss);
          whiteCounts[classification.key] = (whiteCounts[classification.key] || 0) + 1;
        } else {
          blackLosses.push(classification.cpLoss);
          blackCounts[classification.key] = (blackCounts[classification.key] || 0) + 1;
        }

        const swing = Math.abs(scoreToWhiteCP(afterScore) - scoreToWhiteCP(beforeScore));
        if (classification.key === 'blunder' || classification.key === 'mistake' || swing >= 140) {
          criticalMoments.push({
            ply: mv.ply,
            fullmove: mv.fullmove,
            color: mv.color,
            san: mv.san,
            bestSan: bestMoveBefore && ns.chess ? ns.chess.moveToSAN(mv.fenBefore, bestMoveBefore) : bestMoveBefore,
            classification,
            swing: Math.round(swing),
            evalBeforeText: formatEvalText(beforeScore),
            evalAfterText: formatEvalText(afterScore),
          });
        }
      }

      const fallbackScore = afterScore || points[points.length - 1].score;
      points.push({
        ply: mv.ply,
        fullmove: mv.fullmove,
        color: mv.color,
        san: mv.san,
        fen: mv.fenAfter,
        score: afterScore,
        whiteCP: fallbackScore ? Math.max(-800, Math.min(800, scoreToWhiteCP(fallbackScore))) : 0,
        evalText: formatEvalText(afterScore),
        classification,
        evaluated: !!afterScore,
      });

      analyzedMoves.push({
        ...mv,
        scoreBefore: beforeScore,
        scoreAfter: afterScore,
        bestMoveBefore,
        bestSanBefore: bestMoveBefore && ns.chess ? ns.chess.moveToSAN(mv.fenBefore, bestMoveBefore) : null,
        classification,
      });
    }

    const avg = (arr) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : null);
    const whiteACPL = avg(whiteLosses);
    const blackACPL = avg(blackLosses);

    return {
      points,
      analyzedMoves,
      criticalMoments: criticalMoments.slice(0, 6),
      whiteACPL,
      blackACPL,
      whiteAccuracy: accuracyFromACPL(whiteACPL),
      blackAccuracy: accuracyFromACPL(blackACPL),
      whiteCounts,
      blackCounts,
      evaluatedPlies: points.filter((p) => p.ply > 0 && p.evaluated).length,
      totalPlies: moves.length,
    };
  }

  /**
   * Compare two positions (e.g., Game Anchor vs Explored Alternative) cleanly.
   */
  function comparePositions(anchorFen, anchorScore, exploredFen, exploredScore, exploredSan = '') {
    const baseInsights = analyzePositionalInsights(anchorFen);
    const expInsights = analyzePositionalInsights(exploredFen);
    if (!baseInsights || !expInsights) return null;

    const baseCP = anchorScore ? scoreToWhiteCP(anchorScore) : null;
    const expCP = exploredScore ? scoreToWhiteCP(exploredScore) : null;
    const deltaWhiteCP = baseCP != null && expCP != null ? Math.round(expCP - baseCP) : null;
    const materialDeltaCp = expInsights.materialDiffCp - baseInsights.materialDiffCp;

    const notes = [];
    if (deltaWhiteCP != null) {
      const pawns = (deltaWhiteCP / 100).toFixed(2);
      notes.push(
        deltaWhiteCP === 0
          ? 'Same objective evaluation as anchor.'
          : `${deltaWhiteCP > 0 ? '+' : ''}${pawns} pawns White shift (${deltaWhiteCP > 0 ? 'better for White' : 'better for Black'}).`
      );
    } else {
      notes.push('Evaluating variation against anchor…');
    }
    if (materialDeltaCp !== 0) {
      notes.push(`Material shift: ${materialDeltaCp > 0 ? '+' : ''}${(materialDeltaCp / 100).toFixed(1)} White.`);
    }
    if (expInsights.endgameType && expInsights.endgameType !== baseInsights.endgameType) {
      notes.push(`Transitions to ${expInsights.endgameType}.`);
    }

    return {
      exploredSan,
      anchorEvalText: formatEvalText(anchorScore),
      exploredEvalText: formatEvalText(exploredScore),
      deltaWhiteCP,
      materialDeltaCp,
      phase: expInsights.phaseLabel,
      summary: notes.join(' '),
    };
  }

  /**
   * Interactive Variation Explorer starting from any anchor FEN.
   */
  function createVariationExplorer(anchorFen) {
    const chess = ns.chess;
    const parsedAnchor = chess && anchorFen ? chess.parseFEN(anchorFen) : null;
    const cleanAnchor = parsedAnchor ? chess.generateFEN(parsedAnchor) : (chess ? chess.START_FEN : anchorFen);
    const nodes = [{ fen: cleanAnchor, uci: null, san: 'Anchor' }];
    let cursor = 0;

    function playMove(uciOrSan) {
      if (!chess) return null;
      const curFen = nodes[cursor].fen;
      let res = chess.makeMove(curFen, uciOrSan);
      if (!res && typeof uciOrSan === 'string' && /^[a-h][1-8][a-h][1-8]$/i.test(uciOrSan.trim())) {
        res = chess.makeMove(curFen, `${uciOrSan.trim().toLowerCase()}q`);
      }
      if (!res) return null;

      // Truncate forward future branch if branching mid-line, or step forward if matching existing next move
      if (nodes[cursor + 1] && nodes[cursor + 1].uci === res.uci) {
        cursor++;
      } else {
        nodes.splice(cursor + 1);
        nodes.push({ fen: res.fen, uci: res.uci, san: res.san });
        cursor = nodes.length - 1;
      }
      return nodes[cursor];
    }

    function stepBack() {
      if (cursor > 0) cursor--;
      return nodes[cursor];
    }

    function stepForward() {
      if (cursor < nodes.length - 1) cursor++;
      return nodes[cursor];
    }

    function jumpTo(idx) {
      if (idx >= 0 && idx < nodes.length) cursor = idx;
      return nodes[cursor];
    }

    function reset() {
      nodes.splice(1);
      cursor = 0;
      return nodes[0];
    }

    return {
      anchorFen: cleanAnchor,
      playMove,
      stepBack,
      stepForward,
      jumpTo,
      reset,
      currentNode: () => nodes[cursor],
      currentFen: () => nodes[cursor].fen,
      isAtAnchor: () => cursor === 0,
      getLineMoves: () => nodes.slice(1),
      getCursor: () => cursor,
      getLength: () => nodes.length,
    };
  }

  ns.analysis = {
    OPENING_BOOK,
    normalizeCacheKey,
    createEvalCache,
    identifyOpening,
    classifyGamePhase,
    analyzePositionalInsights,
    resolveTerminalScore,
    scoreToWhiteCP,
    scoreToMoverCP,
    formatEvalText,
    classifyMoveQuality,
    accuracyFromACPL,
    computeGameSummary,
    comparePositions,
    createVariationExplorer,
  };
})(typeof window !== 'undefined' ? window : globalThis);
