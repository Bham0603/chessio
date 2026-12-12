// =============================================================================
// src/engine/threat-detection.js — Chessio 2.0 Threat & Tactical Motif Core
// =============================================================================
// Modular tactical analyzer exposed on window.__chessio.threats.
// Reuses window.__chessio.chess for FEN parsing, attack geometry, and legal
// move validation. Zero external dependencies, 100% offline.
//
// Detects:
//   1. Checks & Checkmate / Mate-in-1 Threats (both sides)
//   2. Hanging Pieces (undefended or losing-exchange via SEE)
//   3. Attacked & Defended Pieces (full squareMap + meaningful alerts)
//   4. Forks & Double Attacks (active & 1-move opportunities)
//   5. Absolute & Relative Pins
//   6. Active Skewers & 1-Move Skewer Opportunities
//   7. Discovered Attacks & Discovered Checks
//   8. Tactical Captures (winning material or checking captures via SEE)
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  const PIECE_VALUES = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 20000 };
  const PIECE_NAMES = {
    p: 'Pawn',
    n: 'Knight',
    b: 'Bishop',
    r: 'Rook',
    q: 'Queen',
    k: 'King',
  };
  const FILES = 'abcdefgh';
  const KNIGHT_DELTAS = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
  const BISHOP_DIRS = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
  const ROOK_DIRS = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  const ALL_DIRS = BISHOP_DIRS.concat(ROOK_DIRS);

  const SEVERITY_ORDER = { critical: 4, high: 3, medium: 2, low: 1 };

  function coordsToSq(r, c) {
    return FILES[c] + String(8 - r);
  }

  function colorChar(piece) {
    if (!piece) return null;
    return piece === piece.toUpperCase() ? 'w' : 'b';
  }

  function sideName(c) {
    return c === 'w' ? 'white' : 'black';
  }

  function sideLabel(c) {
    return c === 'w' ? 'White' : 'Black';
  }

  function pieceLabel(piece) {
    if (!piece) return 'Piece';
    const c = colorChar(piece);
    const name = PIECE_NAMES[piece.toLowerCase()] || 'Piece';
    return `${sideLabel(c)} ${name}`;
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

  /**
   * Collect all attackers of color `byColor` hitting square `(tr, tc)` on `board`.
   * Does NOT include X-ray attackers behind blocking pieces unless already exposed.
   */
  function getAttackersOfSquare(board, tr, tc, byColor) {
    const attackers = [];
    const pawnDir = byColor === 'w' ? 1 : -1;
    const pawnChar = byColor === 'w' ? 'P' : 'p';
    for (const dc of [-1, 1]) {
      const r = tr + pawnDir;
      const c = tc + dc;
      if (r >= 0 && r < 8 && c >= 0 && c < 8 && board[r][c] === pawnChar) {
        attackers.push({ r, c, sq: coordsToSq(r, c), piece: pawnChar, type: 'p', value: PIECE_VALUES.p });
      }
    }

    const knightChar = byColor === 'w' ? 'N' : 'n';
    for (const [dr, dc] of KNIGHT_DELTAS) {
      const r = tr + dr;
      const c = tc + dc;
      if (r >= 0 && r < 8 && c >= 0 && c < 8 && board[r][c] === knightChar) {
        attackers.push({ r, c, sq: coordsToSq(r, c), piece: knightChar, type: 'n', value: PIECE_VALUES.n });
      }
    }

    const kingChar = byColor === 'w' ? 'K' : 'k';
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        const r = tr + dr;
        const c = tc + dc;
        if (r >= 0 && r < 8 && c >= 0 && c < 8 && board[r][c] === kingChar) {
          attackers.push({ r, c, sq: coordsToSq(r, c), piece: kingChar, type: 'k', value: PIECE_VALUES.k });
        }
      }
    }

    const bChar = byColor === 'w' ? 'B' : 'b';
    const rChar = byColor === 'w' ? 'R' : 'r';
    const qChar = byColor === 'w' ? 'Q' : 'q';

    for (const [dr, dc] of BISHOP_DIRS) {
      let r = tr + dr;
      let c = tc + dc;
      while (r >= 0 && r < 8 && c >= 0 && c < 8) {
        const p = board[r][c];
        if (p) {
          if (p === bChar || p === qChar) {
            const type = p.toLowerCase();
            attackers.push({ r, c, sq: coordsToSq(r, c), piece: p, type, value: PIECE_VALUES[type] });
          }
          break;
        }
        r += dr;
        c += dc;
      }
    }

    for (const [dr, dc] of ROOK_DIRS) {
      let r = tr + dr;
      let c = tc + dc;
      while (r >= 0 && r < 8 && c >= 0 && c < 8) {
        const p = board[r][c];
        if (p) {
          if (p === rChar || p === qChar) {
            const type = p.toLowerCase();
            attackers.push({ r, c, sq: coordsToSq(r, c), piece: p, type, value: PIECE_VALUES[type] });
          }
          break;
        }
        r += dr;
        c += dc;
      }
    }

    return attackers.sort((a, b) => a.value - b.value);
  }

  /**
   * Compute map of pieces absolutely pinned to their own king.
   * Key: pinned square -> { rayDr, rayDc, pinnerSq, pinnerPiece, kingSq }
   */
  function getAbsolutePinsMap(board, ownerColor) {
    const map = {};
    const kPos = findKing(board, ownerColor);
    if (!kPos) return map;
    const [kr, kc] = kPos;
    const enemyColor = ownerColor === 'w' ? 'b' : 'w';

    for (const [dr, dc] of ALL_DIRS) {
      const isDiag = dr !== 0 && dc !== 0;
      let r = kr + dr;
      let c = kc + dc;
      let blocker = null;

      while (r >= 0 && r < 8 && c >= 0 && c < 8) {
        const p = board[r][c];
        if (p) {
          const pc = colorChar(p);
          if (!blocker) {
            if (pc === ownerColor) {
              blocker = { r, c, sq: coordsToSq(r, c), piece: p };
            } else {
              break;
            }
          } else {
            if (pc === enemyColor) {
              const pt = p.toLowerCase();
              const validSlider = isDiag ? (pt === 'b' || pt === 'q') : (pt === 'r' || pt === 'q');
              if (validSlider) {
                map[blocker.sq] = {
                  pinnedSq: blocker.sq,
                  pinnedPiece: blocker.piece,
                  pinnerSq: coordsToSq(r, c),
                  pinnerPiece: p,
                  kingSq: coordsToSq(kr, kc),
                  rayDr: dr,
                  rayDc: dc,
                };
              }
            }
            break;
          }
        }
        r += dr;
        c += dc;
      }
    }
    return map;
  }

  function isOnSameRay(r1, c1, r2, c2, dr, dc) {
    const dRow = r2 - r1;
    const dCol = c2 - c1;
    if (dRow === 0 && dCol === 0) return true;
    const cross = dRow * dc - dCol * dr;
    return cross === 0;
  }

  /**
   * Pin-aware defender lookup: excludes pinned pieces unless they are moving
   * directly along their pin ray (e.g., recapturing the pinner).
   */
  function getEffectiveDefenders(board, tr, tc, ownerColor, pinsByOwner) {
    const raw = getAttackersOfSquare(board, tr, tc, ownerColor);
    const pins = pinsByOwner || getAbsolutePinsMap(board, ownerColor);
    return raw.filter((d) => {
      const pin = pins[d.sq];
      if (!pin) return true;
      return isOnSameRay(d.r, d.c, tr, tc, pin.rayDr, pin.rayDc);
    });
  }

  /**
   * Pin-aware attacker lookup (for non-king capture threats on a piece).
   */
  function getEffectiveAttackers(board, tr, tc, byColor, pinsByAttacker) {
    const raw = getAttackersOfSquare(board, tr, tc, byColor);
    const pins = pinsByAttacker || getAbsolutePinsMap(board, byColor);
    return raw.filter((a) => {
      const pin = pins[a.sq];
      if (!pin) return true;
      return isOnSameRay(a.r, a.c, tr, tc, pin.rayDr, pin.rayDc);
    });
  }

  /**
   * Compute full capture sequence SEE net gain assuming `sideToStart` captures `(tr, tc)` first.
   */
  function seeCaptureGain(board, tr, tc, sideToStart) {
    const chess = ns.chess;
    const target = board[tr][tc];
    if (!target || !chess) return 0;
    const pins = getAbsolutePinsMap(board, sideToStart);
    const attackers = getEffectiveAttackers(board, tr, tc, sideToStart, pins);
    if (attackers.length === 0) return 0;

    const first = attackers[0];
    const targetVal = PIECE_VALUES[target.toLowerCase()] || 0;
    if (first.type === 'k') {
      const opp = sideToStart === 'w' ? 'b' : 'w';
      const testSim = board.map((r) => r.slice());
      testSim[tr][tc] = first.piece;
      testSim[first.r][first.c] = null;
      if (chess.isSquareAttacked(testSim, tr, tc, opp)) return -9999;
      return targetVal;
    }

    const sim = board.map((r) => r.slice());
    sim[tr][tc] = first.piece;
    sim[first.r][first.c] = null;

    const firstVal = PIECE_VALUES[first.type] || 0;
    const gain = [targetVal];
    let occupierVal = firstVal;
    let turn = sideToStart === 'w' ? 'b' : 'w';

    for (let i = 1; i < 12; i++) {
      const curPins = getAbsolutePinsMap(sim, turn);
      const nextAtts = getEffectiveAttackers(sim, tr, tc, turn, curPins);
      if (nextAtts.length === 0) break;
      const cap = nextAtts[0];
      if (cap.type === 'k') {
        const opp = turn === 'w' ? 'b' : 'w';
        const testSim = sim.map((r) => r.slice());
        testSim[tr][tc] = cap.piece;
        testSim[cap.r][cap.c] = null;
        if (chess.isSquareAttacked(testSim, tr, tc, opp)) break;
      }
      gain.push(occupierVal - gain[gain.length - 1]);
      occupierVal = PIECE_VALUES[cap.type] || 0;
      sim[tr][tc] = cap.piece;
      sim[cap.r][cap.c] = null;
      turn = turn === 'w' ? 'b' : 'w';
    }

    let d = gain.length - 1;
    while (d > 0) {
      gain[d - 1] = -Math.max(-gain[d - 1], gain[d]);
      d--;
    }
    return gain[0];
  }

  /**
   * Evaluate meaningful enemy targets currently attacked by a piece at `(r, c)`.
   */
  function getAttackedTargetsFromSquare(board, r, c, moverColor, pinsByOwner) {
    const piece = board[r][c];
    if (!piece) return [];
    const type = piece.toLowerCase();
    const myVal = PIECE_VALUES[type] || 0;
    const enemyColor = moverColor === 'w' ? 'b' : 'w';
    const enemyPins = getAbsolutePinsMap(board, enemyColor);
    const pin = pinsByOwner ? pinsByOwner[coordsToSq(r, c)] : null;
    const targets = [];

    const checkSq = (tr, tc) => {
      if (tr < 0 || tr >= 8 || tc < 0 || tc >= 8) return;
      if (pin && !isOnSameRay(r, c, tr, tc, pin.rayDr, pin.rayDc)) return;
      const t = board[tr][tc];
      if (!t || colorChar(t) !== enemyColor) return;
      const tt = t.toLowerCase();
      const tVal = PIECE_VALUES[tt] || 0;
      const defs = getEffectiveDefenders(board, tr, tc, enemyColor, enemyPins);
      const isUndefended = defs.length === 0;
      const isHigherValue = tVal > myVal;
      if (tt === 'k' || isHigherValue || isUndefended) {
        targets.push({
          r: tr,
          c: tc,
          sq: coordsToSq(tr, tc),
          piece: t,
          type: tt,
          value: tVal,
          defended: !isUndefended,
        });
      }
    };

    if (type === 'p') {
      const dir = moverColor === 'w' ? -1 : 1;
      checkSq(r + dir, c - 1);
      checkSq(r + dir, c + 1);
    } else if (type === 'n') {
      for (const [dr, dc] of KNIGHT_DELTAS) checkSq(r + dr, c + dc);
    } else if (type === 'k') {
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (dr !== 0 || dc !== 0) checkSq(r + dr, c + dc);
        }
      }
    } else {
      const dirs = type === 'b' ? BISHOP_DIRS : type === 'r' ? ROOK_DIRS : ALL_DIRS;
      for (const [dr, dc] of dirs) {
        let nr = r + dr;
        let nc = c + dc;
        while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
          const p = board[nr][nc];
          if (p) {
            checkSq(nr, nc);
            break;
          }
          nr += dr;
          nc += dc;
        }
      }
    }

    return targets;
  }

  /**
   * Detect checking pieces on a king in check.
   */
  function findCheckingPieces(board, checkedColor) {
    const kPos = findKing(board, checkedColor);
    if (!kPos) return [];
    const byColor = checkedColor === 'w' ? 'b' : 'w';
    return getAttackersOfSquare(board, kPos[0], kPos[1], byColor).map((a) => ({
      ...a,
      kingSq: coordsToSq(kPos[0], kPos[1]),
    }));
  }

  /**
   * Analyze a chess position (FEN) for all 10 tactical and positional threat categories.
   *
   * @param {string} fen
   * @param {Object} [options] - Optional { maxThreats: 24 }
   * @returns {Object} Structured threat report + per-square attack/defense map
   */
  function analyzePosition(fen, options = {}) {
    const chess = ns.chess;
    const emptyCounts = { critical: 0, high: 0, medium: 0, low: 0, total: 0 };
    if (!chess) {
      return { fen: fen || '', valid: false, terminal: false, turn: 'w', inCheck: false, threats: [], squareMap: {}, counts: emptyCounts };
    }

    const state = chess.parseFEN(fen);
    if (!state) {
      return { fen: fen || '', valid: false, terminal: false, turn: 'w', inCheck: false, threats: [], squareMap: {}, counts: emptyCounts };
    }

    const { board, turn } = state;
    const enemy = turn === 'w' ? 'b' : 'w';
    const legalMoves = chess.generateLegalMoves(state);
    const inCheck = chess.isInCheck(board, turn);

    const wPins = getAbsolutePinsMap(board, 'w');
    const bPins = getAbsolutePinsMap(board, 'b');
    const pinsFor = (c) => (c === 'w' ? wPins : bPins);

    const threats = [];
    const seenKeys = new Set();
    const addThreat = (t) => {
      const key = `${t.type}:${t.attackerSquare || ''}:${t.targetSquare || ''}:${t.squares.join(',')}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      threats.push({
        id: key,
        confidence: t.confidence || 'confirmed',
        validated: true,
        arrow: t.arrow || null,
        ...t,
      });
    };

    // ── Build full per-square attack/defense map (requirements 2, 3, 4) ────────
    const squareMap = {};
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const piece = board[r][c];
        if (!piece) continue;
        const sq = coordsToSq(r, c);
        const owner = colorChar(piece);
        const attColor = owner === 'w' ? 'b' : 'w';
        const attackers = getEffectiveAttackers(board, r, c, attColor, pinsFor(attColor));
        const defenders = getEffectiveDefenders(board, r, c, owner, pinsFor(owner));
        const isKing = piece.toLowerCase() === 'k';

        // Check if hanging (undefended & attacked, or strictly losing material via SEE)
        let seeGain = 0;
        if (!isKing && attackers.length > 0) {
          seeGain = seeCaptureGain(board, r, c, attColor);
        }
        const isAttacked = attackers.length > 0;
        const isDefended = defenders.length > 0;
        const isHanging = !isKing && isAttacked && (!isDefended || seeGain >= 90);

        squareMap[sq] = {
          sq,
          piece,
          type: piece.toLowerCase(),
          color: sideName(owner),
          attackers,
          defenders,
          isAttacked,
          isDefended,
          isHanging,
          seeLossForOwner: Math.max(0, seeGain),
        };
      }
    }

    // ── Terminal state: Checkmate or Stalemate ───────────────────────────────
    if (legalMoves.length === 0) {
      if (inCheck) {
        const checkers = findCheckingPieces(board, turn);
        const kSq = checkers[0]?.kingSq || coordsToSq(...findKing(board, turn));
        addThreat({
          type: 'checkmate',
          categoryLabel: 'Checkmate',
          attackingPiece: checkers[0]?.piece || '',
          attackerName: checkers[0] ? pieceLabel(checkers[0].piece) : sideLabel(enemy),
          targetPiece: turn === 'w' ? 'K' : 'k',
          targetSquare: kSq,
          attackerSquare: checkers[0]?.sq || null,
          attackingSide: sideName(enemy),
          defendingSide: sideName(turn),
          severity: 'critical',
          squares: [kSq, ...checkers.map((ch) => ch.sq)],
          arrow: checkers[0] ? { from: checkers[0].sq, to: kSq } : null,
          explanation: `${sideLabel(enemy)} delivers checkmate on ${kSq} with no legal response.`,
          confidence: 'confirmed',
        });
      }
      return {
        fen: chess.generateFEN(state),
        valid: true,
        terminal: true,
        checkmate: inCheck,
        stalemate: !inCheck,
        turn: sideName(turn),
        inCheck,
        threats,
        squareMap,
        counts: {
          critical: threats.filter((t) => t.severity === 'critical').length,
          high: 0,
          medium: 0,
          low: 0,
          total: threats.length,
        },
      };
    }

    // ── 1. Current Checks ────────────────────────────────────────────────────
    if (inCheck) {
      const checkers = findCheckingPieces(board, turn);
      for (const chk of checkers) {
        addThreat({
          type: 'check',
          categoryLabel: 'Check',
          attackingPiece: chk.piece,
          attackerName: pieceLabel(chk.piece),
          targetPiece: turn === 'w' ? 'K' : 'k',
          targetSquare: chk.kingSq,
          attackerSquare: chk.sq,
          attackingSide: sideName(enemy),
          defendingSide: sideName(turn),
          severity: 'critical',
          squares: [chk.kingSq, chk.sq],
          arrow: { from: chk.sq, to: chk.kingSq },
          explanation: `${pieceLabel(chk.piece)} on ${chk.sq} is giving check to ${sideLabel(turn)}'s King on ${chk.kingSq}.`,
          confidence: 'confirmed',
        });
      }
    }

    // ── 2. Immediate Mating Threats (Mate-in-1 for mover OR if ignored) ─────
    for (const m of legalMoves) {
      const next = chess.makeMove(state, m.uci);
      if (next && chess.isCheckmate(next.state)) {
        addThreat({
          type: 'mate_threat',
          categoryLabel: 'Mating Threat',
          attackingPiece: m.piece,
          attackerName: pieceLabel(m.piece),
          targetPiece: enemy === 'w' ? 'K' : 'k',
          targetSquare: m.to,
          attackerSquare: m.from,
          attackingSide: sideName(turn),
          defendingSide: sideName(enemy),
          severity: 'critical',
          squares: [m.from, m.to],
          arrow: { from: m.from, to: m.to },
          explanation: `${sideLabel(turn)} has an immediate mate-in-1 with ${next.san} (${m.from}→${m.to}).`,
          confidence: 'confirmed',
        });
        break; // Report top immediate mate-in-1 cleanly without spamming duplicates
      }
    }

    // Also check if non-moving side threatens mate-in-1 if unaddressed (only when mover isn't already in check)
    if (!inCheck) {
      const nullTurnState = { ...state, turn: enemy, ep: '-' };
      const enemyMoves = chess.generateLegalMoves(nullTurnState);
      for (const em of enemyMoves) {
        const next = chess.makeMove(nullTurnState, em.uci);
        if (next && chess.isCheckmate(next.state)) {
          const targetKingSq = coordsToSq(...findKing(board, turn));
          addThreat({
            type: 'mate_threat',
            categoryLabel: 'Mating Threat',
            attackingPiece: em.piece,
            attackerName: pieceLabel(em.piece),
            targetPiece: turn === 'w' ? 'K' : 'k',
            targetSquare: em.to,
            attackerSquare: em.from,
            attackingSide: sideName(enemy),
            defendingSide: sideName(turn),
            severity: 'critical',
            squares: [em.from, em.to, targetKingSq],
            arrow: { from: em.from, to: em.to },
            explanation: `${sideLabel(enemy)} threatens mate-in-1 via ${next.san} if left unaddressed.`,
            confidence: 'tactical',
          });
          break;
        }
      }
    }

    // ── 3 & 4. Hanging Pieces & Attacked/Defended Pieces ─────────────────────
    for (const sq of Object.keys(squareMap)) {
      const entry = squareMap[sq];
      if (entry.type === 'k') continue;
      const attSide = entry.color === 'white' ? 'black' : 'white';
      const bestAtt = entry.attackers[0];

      if (entry.isHanging) {
        const pVal = PIECE_VALUES[entry.type] || 100;
        const severity = pVal >= 500 || entry.seeLossForOwner >= 300 ? 'high' : 'medium';
        const defenseTxt = entry.isDefended
          ? `under-defended (loses ~${(entry.seeLossForOwner / 100).toFixed(1)} pawns via exchange)`
          : 'completely undefended';
        addThreat({
          type: 'hanging_piece',
          categoryLabel: 'Hanging Piece',
          attackingPiece: bestAtt.piece,
          attackerName: pieceLabel(bestAtt.piece),
          targetPiece: entry.piece,
          targetSquare: sq,
          attackerSquare: bestAtt.sq,
          attackingSide: attSide,
          defendingSide: entry.color,
          severity,
          squares: [sq, bestAtt.sq],
          arrow: { from: bestAtt.sq, to: sq },
          explanation: `${pieceLabel(entry.piece)} on ${sq} is attacked by ${pieceLabel(bestAtt.piece)} on ${bestAtt.sq} and is ${defenseTxt}.`,
          confidence: 'confirmed',
        });
      } else if (entry.isAttacked && entry.isDefended) {
        // Defended piece under direct pressure (keep as low-severity informative alert)
        const defList = entry.defenders.map((d) => `${d.piece.toUpperCase()}@${d.sq}`).join(', ');
        addThreat({
          type: 'attacked_piece',
          categoryLabel: 'Attacked (Defended)',
          attackingPiece: bestAtt.piece,
          attackerName: pieceLabel(bestAtt.piece),
          targetPiece: entry.piece,
          targetSquare: sq,
          attackerSquare: bestAtt.sq,
          attackingSide: attSide,
          defendingSide: entry.color,
          severity: 'low',
          squares: [sq, bestAtt.sq],
          arrow: null,
          explanation: `${pieceLabel(entry.piece)} on ${sq} is attacked by ${pieceLabel(bestAtt.piece)} (${bestAtt.sq}) but defended by ${defList}.`,
          confidence: 'confirmed',
        });
      }
    }

    // ── 5. Pins (Absolute & Relative) & 6. Active Skewers ────────────────────
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const slider = board[r][c];
        if (!slider) continue;
        const st = slider.toLowerCase();
        if (st !== 'b' && st !== 'r' && st !== 'q') continue;
        const sColor = colorChar(slider);
        const sSq = coordsToSq(r, c);
        const dirs = st === 'b' ? BISHOP_DIRS : st === 'r' ? ROOK_DIRS : ALL_DIRS;

        for (const [dr, dc] of dirs) {
          let nr = r + dr;
          let nc = c + dc;
          let first = null;
          let second = null;

          while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
            const p = board[nr][nc];
            if (p) {
              if (!first) {
                first = { r: nr, c: nc, sq: coordsToSq(nr, nc), piece: p, color: colorChar(p), type: p.toLowerCase() };
              } else {
                second = { r: nr, c: nc, sq: coordsToSq(nr, nc), piece: p, color: colorChar(p), type: p.toLowerCase() };
                break;
              }
            }
            nr += dr;
            nc += dc;
          }

          if (!first || !second) continue;
          if (first.color === sColor || second.color !== first.color) continue;

          const fVal = PIECE_VALUES[first.type] || 0;
          const bVal = PIECE_VALUES[second.type] || 0;
          const sVal = PIECE_VALUES[st] || 0;

          // Pin: first is shielded in front of a higher-value second (King or Queen/Rook)
          if (second.type === 'k' || (fVal < bVal && (second.type === 'q' || second.type === 'r'))) {
            const isAbsolute = second.type === 'k';
            const severity = isAbsolute ? (fVal >= 320 ? 'high' : 'medium') : 'medium';
            addThreat({
              type: 'pin',
              categoryLabel: isAbsolute ? 'Absolute Pin' : 'Relative Pin',
              attackingPiece: slider,
              attackerName: pieceLabel(slider),
              targetPiece: first.piece,
              targetSquare: first.sq,
              attackerSquare: sSq,
              attackingSide: sideName(sColor),
              defendingSide: sideName(first.color),
              severity,
              squares: [sSq, first.sq, second.sq],
              arrow: { from: sSq, to: first.sq },
              explanation: `${pieceLabel(slider)} (${sSq}) ${isAbsolute ? 'absolutely' : 'relatively'} pins ${pieceLabel(first.piece)} (${first.sq}) against ${pieceLabel(second.piece)} (${second.sq}).`,
              confidence: 'confirmed',
            });
          } else if (first.type === 'k' && bVal >= 300) {
            // Active King Skewer
            addThreat({
              type: 'skewer',
              categoryLabel: 'Skewer',
              attackingPiece: slider,
              attackerName: pieceLabel(slider),
              targetPiece: second.piece,
              targetSquare: second.sq,
              attackerSquare: sSq,
              attackingSide: sideName(sColor),
              defendingSide: sideName(first.color),
              severity: 'critical',
              squares: [sSq, first.sq, second.sq],
              arrow: { from: sSq, to: second.sq },
              explanation: `${pieceLabel(slider)} (${sSq}) skewers ${pieceLabel(first.piece)} (${first.sq}) to win ${pieceLabel(second.piece)} behind it (${second.sq}).`,
              confidence: 'confirmed',
            });
          } else if (fVal > bVal && bVal >= 300 && (fVal > sVal || !squareMap[first.sq]?.isDefended)) {
            // Active Skewer against Queen/Rook
            addThreat({
              type: 'skewer',
              categoryLabel: 'Skewer',
              attackingPiece: slider,
              attackerName: pieceLabel(slider),
              targetPiece: second.piece,
              targetSquare: second.sq,
              attackerSquare: sSq,
              attackingSide: sideName(sColor),
              defendingSide: sideName(first.color),
              severity: 'high',
              squares: [sSq, first.sq, second.sq],
              arrow: { from: sSq, to: first.sq },
              explanation: `${pieceLabel(slider)} (${sSq}) skewers ${pieceLabel(first.piece)} (${first.sq}), exposing ${pieceLabel(second.piece)} (${second.sq}).`,
              confidence: 'confirmed',
            });
          }
        }
      }
    }

    // ── 7. Active Forks / Double Attacks on the Board ────────────────────────
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const piece = board[r][c];
        if (!piece) continue;
        const pColor = colorChar(piece);
        const sq = coordsToSq(r, c);
        const targets = getAttackedTargetsFromSquare(board, r, c, pColor, pinsFor(pColor));
        if (targets.length >= 2) {
          const highTargets = targets.filter((t) => t.type === 'k' || t.value >= 300 || !t.defended);
          if (highTargets.length >= 2) {
            const hasKingOrQueen = highTargets.some((t) => t.type === 'k' || t.type === 'q');
            addThreat({
              type: 'fork',
              categoryLabel: 'Double Attack / Fork',
              attackingPiece: piece,
              attackerName: pieceLabel(piece),
              targetPiece: highTargets[0].piece,
              targetSquare: highTargets[0].sq,
              attackerSquare: sq,
              attackingSide: sideName(pColor),
              defendingSide: sideName(pColor === 'w' ? 'b' : 'w'),
              severity: hasKingOrQueen ? 'high' : 'medium',
              squares: [sq, ...highTargets.map((t) => t.sq)],
              arrow: { from: sq, to: highTargets[0].sq },
              explanation: `${pieceLabel(piece)} on ${sq} simultaneously attacks ${highTargets.map((t) => `${PIECE_NAMES[t.type]} (${t.sq})`).join(' and ')}.`,
              confidence: 'confirmed',
            });
          }
        }
      }
    }

    // ── 8. Legal 1-Move Tactical Opportunities for Side-to-Move ──────────────
    // Fork opportunities, Skewer opportunities, and SEE-positive Tactical Captures
    for (const m of legalMoves) {
      const afterRes = chess.makeMove(state, m.uci);
      if (!afterRes) continue;
      const afterBoard = afterRes.board || afterRes.state.board;
      const moverType = m.piece.toLowerCase();

      // Evaluate if landing square m.to is immediately losing for mover without forcing check
      const isGivingCheck = chess.isInCheck(afterBoard, enemy);
      const lossOnDest = seeCaptureGain(afterBoard, m.tr, m.tc, enemy);
      const capGain = m.captured ? (PIECE_VALUES[m.captured.toLowerCase()] || 0) : 0;
      const netSafe = capGain - lossOnDest >= 0 || lossOnDest <= 20;

      // 8A. Tactical Captures (winning material cleanly via SEE or checking capture)
      if (m.captured) {
        const promoBonus = m.promo ? (PIECE_VALUES[m.promo] || 0) - 100 : 0;
        const netCapture = capGain + promoBonus - Math.max(0, lossOnDest);
        if (netCapture >= 90 || (isGivingCheck && netCapture >= 0 && capGain >= 100)) {
          addThreat({
            type: 'tactical_capture',
            categoryLabel: 'Tactical Capture',
            attackingPiece: m.piece,
            attackerName: pieceLabel(m.piece),
            targetPiece: m.captured,
            targetSquare: m.to,
            attackerSquare: m.from,
            attackingSide: sideName(turn),
            defendingSide: sideName(enemy),
            severity: netCapture >= 450 ? 'high' : 'medium',
            squares: [m.from, m.to],
            arrow: { from: m.from, to: m.to },
            explanation: `${nextSanSafe(afterRes)} captures ${pieceLabel(m.captured)} on ${m.to}${netCapture >= 90 ? ` winning ~${(netCapture / 100).toFixed(1)} pawns net` : ' with check'}.`,
            confidence: 'confirmed',
          });
        }
      }

      // 8B. 1-Move Fork Opportunity
      if (moverType !== 'k' && (netSafe || isGivingCheck)) {
        const afterTargets = getAttackedTargetsFromSquare(afterBoard, m.tr, m.tc, turn, getAbsolutePinsMap(afterBoard, turn));
        const forkTargets = afterTargets.filter((t) => t.type === 'k' || t.value >= 320 || !t.defended);
        if (forkTargets.length >= 2) {
          // Ensure at least one high-value or king target isn't trivially stopped or mover isn't just recaptured cleanly if non-checking
          const hasKing = forkTargets.some((t) => t.type === 'k');
          const bigTargets = forkTargets.filter((t) => t.type === 'k' || t.type === 'q' || t.type === 'r' || !t.defended);
          if (bigTargets.length >= 2 && (hasKing || netSafe)) {
            addThreat({
              type: 'fork',
              categoryLabel: 'Fork Opportunity',
              attackingPiece: m.piece,
              attackerName: pieceLabel(m.piece),
              targetPiece: forkTargets[0].piece,
              targetSquare: m.to,
              attackerSquare: m.from,
              attackingSide: sideName(turn),
              defendingSide: sideName(enemy),
              severity: hasKing || forkTargets.some((t) => t.type === 'q') ? 'high' : 'medium',
              squares: [m.from, m.to, ...forkTargets.map((t) => t.sq)],
              arrow: { from: m.from, to: m.to },
              explanation: `${afterRes.san} forks ${forkTargets.map((t) => `${PIECE_NAMES[t.type]} on ${t.sq}`).join(' and ')}.`,
              confidence: 'tactical',
            });
          }
        }
      }

      // 8C. 1-Move Skewer Opportunity (slider moves to attack front K/Q/R with B/N/R/Q behind)
      if ((moverType === 'b' || moverType === 'r' || moverType === 'q') && (netSafe || isGivingCheck)) {
        const sDirs = moverType === 'b' ? BISHOP_DIRS : moverType === 'r' ? ROOK_DIRS : ALL_DIRS;
        for (const [dr, dc] of sDirs) {
          let nr = m.tr + dr;
          let nc = m.tc + dc;
          let first = null;
          let second = null;
          while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
            const p = afterBoard[nr][nc];
            if (p) {
              if (!first) {
                first = { piece: p, color: colorChar(p), type: p.toLowerCase(), sq: coordsToSq(nr, nc) };
              } else {
                second = { piece: p, color: colorChar(p), type: p.toLowerCase(), sq: coordsToSq(nr, nc) };
                break;
              }
            }
            nr += dr;
            nc += dc;
          }
          if (!first || !second) continue;
          if (first.color !== enemy || second.color !== enemy) continue;
          const fVal = PIECE_VALUES[first.type] || 0;
          const bVal = PIECE_VALUES[second.type] || 0;
          if ((first.type === 'k' || fVal > bVal) && bVal >= 300) {
            addThreat({
              type: 'skewer',
              categoryLabel: 'Skewer Opportunity',
              attackingPiece: m.piece,
              attackerName: pieceLabel(m.piece),
              targetPiece: second.piece,
              targetSquare: second.sq,
              attackerSquare: m.from,
              attackingSide: sideName(turn),
              defendingSide: sideName(enemy),
              severity: first.type === 'k' || first.type === 'q' ? 'high' : 'medium',
              squares: [m.from, m.to, first.sq, second.sq],
              arrow: { from: m.from, to: m.to },
              explanation: `${afterRes.san} skewers ${PIECE_NAMES[first.type]} (${first.sq}) against ${PIECE_NAMES[second.type]} (${second.sq}).`,
              confidence: 'tactical',
            });
          }
        }
      }
    }

    // ── 9. Discovered Attacks & Discovered Checks (for side-to-move) ─────────
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const slider = board[r][c];
        if (!slider || colorChar(slider) !== turn) continue;
        const st = slider.toLowerCase();
        if (st !== 'b' && st !== 'r' && st !== 'q') continue;
        const dirs = st === 'b' ? BISHOP_DIRS : st === 'r' ? ROOK_DIRS : ALL_DIRS;

        for (const [dr, dc] of dirs) {
          let nr = r + dr;
          let nc = c + dc;
          let blocker = null;
          let target = null;

          while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
            const p = board[nr][nc];
            if (p) {
              const pc = colorChar(p);
              if (!blocker) {
                if (pc === turn) {
                  blocker = { r: nr, c: nc, sq: coordsToSq(nr, nc), piece: p, type: p.toLowerCase() };
                } else {
                  break;
                }
              } else {
                if (pc === enemy) {
                  target = { r: nr, c: nc, sq: coordsToSq(nr, nc), piece: p, type: p.toLowerCase() };
                }
                break;
              }
            }
            nr += dr;
            nc += dc;
          }

          if (!blocker || !target) continue;
          const tVal = PIECE_VALUES[target.type] || 0;
          const tUndefended = squareMap[target.sq] && !squareMap[target.sq].isDefended;
          const sVal = PIECE_VALUES[st] || 0;
          if (target.type !== 'k' && tVal < 300 && !tUndefended) continue;
          if (target.type !== 'k' && tVal <= sVal && !tUndefended) continue;

          // Find legal moves by `blocker` that step OFF this ray
          const offRayMoves = legalMoves.filter(
            (m) => m.fr === blocker.r && m.fc === blocker.c && !isOnSameRay(r, c, m.tr, m.tc, dr, dc)
          );
          if (offRayMoves.length === 0) continue;

          // Prefer safe or checking/capturing uncovering move to avoid false-positive junk moves
          let bestDiscoveryMove = null;
          let bestDiscoveryScore = -Infinity;
          for (const dm of offRayMoves) {
            const res = chess.makeMove(state, dm.uci);
            if (!res) continue;
            const dLoss = seeCaptureGain(res.state.board, dm.tr, dm.tc, enemy);
            const dCap = dm.captured ? (PIECE_VALUES[dm.captured.toLowerCase()] || 0) : 0;
            const dCheck = chess.isInCheck(res.state.board, enemy) ? 200 : 0;
            const sc = dCap + dCheck - Math.max(0, dLoss);
            if (sc > bestDiscoveryScore) {
              bestDiscoveryScore = sc;
              bestDiscoveryMove = { move: dm, san: res.san, isCheck: dCheck > 0, netSafe: sc >= -20 };
            }
          }

          if (!bestDiscoveryMove || (!bestDiscoveryMove.netSafe && target.type !== 'k')) continue;

          const isDiscCheck = target.type === 'k';
          addThreat({
            type: 'discovered_attack',
            categoryLabel: isDiscCheck ? 'Discovered Check' : 'Discovered Attack',
            attackingPiece: slider,
            attackerName: pieceLabel(slider),
            targetPiece: target.piece,
            targetSquare: target.sq,
            attackerSquare: coordsToSq(r, c),
            attackingSide: sideName(turn),
            defendingSide: sideName(enemy),
            severity: isDiscCheck || target.type === 'q' ? 'high' : 'medium',
            squares: [coordsToSq(r, c), blocker.sq, bestDiscoveryMove.move.to, target.sq],
            arrow: { from: bestDiscoveryMove.move.from, to: bestDiscoveryMove.move.to },
            explanation: `Moving ${PIECE_NAMES[blocker.type]} (${bestDiscoveryMove.san}) uncovers ${pieceLabel(slider)} (${coordsToSq(r, c)}) against ${pieceLabel(target.piece)} on ${target.sq}.`,
            confidence: 'tactical',
          });
        }
      }
    }

    // Sort strictly by severity (critical -> high -> medium -> low) and limit clutter
    threats.sort((a, b) => {
      const sDiff = (SEVERITY_ORDER[b.severity] || 0) - (SEVERITY_ORDER[a.severity] || 0);
      if (sDiff !== 0) return sDiff;
      return (a.targetSquare || '').localeCompare(b.targetSquare || '');
    });

    const maxThreats = typeof options.maxThreats === 'number' ? options.maxThreats : 24;
    const limited = threats.slice(0, maxThreats);
    const counts = {
      critical: limited.filter((t) => t.severity === 'critical').length,
      high: limited.filter((t) => t.severity === 'high').length,
      medium: limited.filter((t) => t.severity === 'medium').length,
      low: limited.filter((t) => t.severity === 'low').length,
      total: limited.length,
    };

    return {
      fen: chess.generateFEN(state),
      valid: true,
      terminal: false,
      checkmate: false,
      stalemate: false,
      turn: sideName(turn),
      inCheck,
      threats: limited,
      squareMap,
      counts,
    };
  }

  function nextSanSafe(makeMoveResult) {
    return (makeMoveResult && makeMoveResult.san) ? makeMoveResult.san : 'Move';
  }

  ns.threats = {
    PIECE_VALUES,
    SEVERITY_ORDER,
    getAttackersOfSquare,
    getAbsolutePinsMap,
    getEffectiveDefenders,
    getEffectiveAttackers,
    seeCaptureGain,
    analyzePosition,
  };
})(typeof window !== 'undefined' ? window : globalThis);
