// =============================================================================
// src/engine/move-reader.js — Chessio 2.0 Resilient Live Move Reader
// =============================================================================
// Exposed on window.__chessio.moveReader.
// Consolidates:
//   - Authoritative SAN stream reconstruction (Chess.com / Lichess + custom FEN)
//   - 1-ply and bounded 2-ply legal bridge recovery when DOM frames are missed
//   - New game / rematch / reset / position navigation detection without duplication
//   - Host game metadata extraction (players, ratings, site, date, result)
// Depends strictly on window.__chessio.chess for legality, captures,
// castling, promotions, checks, and checkmates.
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  function getChess() {
    return ns.chess || null;
  }

  function todayPgnDate() {
    const d = new Date();
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}.${m}.${day}`;
  }

  function moveRecordFromResult(res, fenBefore, plyNum) {
    const chess = getChess();
    const st = chess ? chess.parseFEN(fenBefore) : null;
    return {
      ply: plyNum,
      fullmove: st ? st.fullmove : 1,
      color: st && st.turn === 'b' ? 'black' : 'white',
      san: res.san,
      uci: res.uci,
      from: res.move.from,
      to: res.move.to,
      captured: res.move.captured || null,
      isCastle: res.move.isCastle || null,
      promo: res.move.promo || null,
      fenBefore,
      fenAfter: res.fen,
    };
  }

  /**
   * Find 1-ply or bounded 2-ply legal move sequence bridging fromFen -> targetFen.
   * Uses piece placement match plus turn match when helpful so castling/en-passant
   * transitions and fast premoves reconstruct accurately without duplicate plies.
   */
  function findLegalBridge(fromFen, targetFen, maxPlies = 2) {
    const chess = getChess();
    if (!chess || !fromFen || !targetFen) return null;
    if (chess.samePosition(fromFen, targetFen, false)) return [];

    const targetParsed = chess.parseFEN(targetFen);
    const fromParsed = chess.parseFEN(fromFen);
    if (!targetParsed || !fromParsed) return null;

    // Strategy A: 1-ply legal move search
    const leg1 = chess.generateLegalMoves(fromParsed);
    for (const m1 of leg1) {
      const r1 = chess.makeMove(fromParsed, m1.uci);
      if (r1 && chess.samePosition(r1.fen, targetFen, false)) {
        return [moveRecordFromResult(r1, fromFen, 1)];
      }
    }

    if (maxPlies < 2) return null;

    // Strategy B: 2-ply legal move search (catches opponent quick reply / missed frame)
    // Filter first moves efficiently: target side-to-move must equal fromParsed.turn after 2 plies
    if (targetParsed.turn !== fromParsed.turn) return null;

    for (const m1 of leg1) {
      const r1 = chess.makeMove(fromParsed, m1.uci);
      if (!r1) continue;
      const leg2 = chess.generateLegalMoves(r1.state);
      for (const m2 of leg2) {
        const r2 = chess.makeMove(r1.state, m2.uci);
        if (r2 && chess.samePosition(r2.fen, targetFen, false)) {
          return [
            moveRecordFromResult(r1, fromFen, 1),
            moveRecordFromResult(r2, r1.fen, 2),
          ];
        }
      }
    }

    return null;
  }

  /**
   * Detect if host board + host SAN stream represents a fresh new game or rematch
   * relative to the previously tracked game state.
   */
  function detectGameResetOrRematch(opts = {}) {
    const chess = getChess();
    if (!chess) return { reset: false, reason: null };

    const liveFen = opts.liveFen || null;
    const prevMoves = Array.isArray(opts.prevMoves) ? opts.prevMoves : [];
    const hostSans = Array.isArray(opts.hostSans) ? opts.hostSans : [];
    const prevLiveFen = opts.prevLiveFen || null;
    const prevEnded = !!opts.prevEnded;

    // 1. Fresh starting position after previous moves or completed game
    if (liveFen && chess.samePosition(liveFen, chess.START_FEN, false)) {
      if (prevEnded || (prevMoves.length >= 2 && hostSans.length <= 1)) {
        return { reset: true, reason: prevEnded ? 'rematch' : 'new_game' };
      }
    }

    // 2. Host SAN stream shrank dramatically or changed opening move -> new game/rematch started!
    if (prevMoves.length >= 3 && hostSans.length > 0 && hostSans.length < prevMoves.length - 1) {
      const firstMatches = normalizeSanSimple(hostSans[0]) === normalizeSanSimple(prevMoves[0]?.san);
      if (!firstMatches || prevEnded || hostSans.length <= 2) {
        return { reset: true, reason: prevEnded ? 'rematch' : 'new_game' };
      }
    }

    // 3. Previously ended game followed immediately by opening move 1 (white or white+black already played)
    if (prevEnded && prevLiveFen && liveFen && !chess.samePosition(prevLiveFen, liveFen, false)) {
      const fromStart = findLegalBridge(chess.START_FEN, liveFen, 2);
      if (fromStart && fromStart.length > 0 && prevMoves.length >= 4) {
        return { reset: true, reason: 'rematch' };
      }
    }

    return { reset: false, reason: null };
  }

  function normalizeSanSimple(san) {
    return String(san || '').replace(/[+#!?]+$/g, '').trim();
  }

  /**
   * Extract player names, ratings, event, date, and result metadata safely from
   * Chess.com or Lichess DOM containers without relying on a single fragile selector.
   */
  function extractHostMetadata(site, doc = null, boardOrientation = 'white') {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    const meta = {
      Event: site === 'chesscom' ? 'Chess.com Game' : (site === 'lichess' ? 'Lichess Game' : 'Chessio Game'),
      Site: site === 'chesscom' ? 'Chess.com' : (site === 'lichess' ? 'Lichess' : 'Chessio'),
      Date: todayPgnDate(),
      White: 'White',
      Black: 'Black',
    };
    if (!d || typeof d.querySelectorAll !== 'function') return meta;

    const cleanName = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const parseElo = (s) => {
      const m = String(s || '').match(/\b([3-9]\d{2}|[123]\d{3})\b/);
      return m ? m[1] : null;
    };

    try {
      if (site === 'chesscom') {
        const playerBoxes = Array.from(d.querySelectorAll('.player-component, .player-tagline, [data-cy="player-info"]'));
        if (playerBoxes.length >= 2) {
          // Chess.com renders top player first in DOM, bottom player second
          const topEl = playerBoxes[0];
          const botEl = playerBoxes[playerBoxes.length - 1];
          const readPlayer = (el) => {
            const nameEl = el.querySelector?.('.user-username-component, .user-tagline-username, [data-test-element="user-tagline-username"], a[href*="/member/"]');
            const ratingEl = el.querySelector?.('.user-tagline-rating, [data-test-element="user-tagline-rating"], .rating');
            const name = cleanName(nameEl?.textContent || '') || null;
            const elo = parseElo(ratingEl?.textContent || el.textContent || '');
            return { name, elo };
          };
          const topP = readPlayer(topEl);
          const botP = readPlayer(botEl);
          const bottomIsWhite = boardOrientation !== 'black';
          const wP = bottomIsWhite ? botP : topP;
          const bP = bottomIsWhite ? topP : botP;
          if (wP.name) meta.White = wP.name;
          if (bP.name) meta.Black = bP.name;
          if (wP.elo) meta.WhiteElo = wP.elo;
          if (bP.elo) meta.BlackElo = bP.elo;
        }
      } else if (site === 'lichess') {
        const topEl = d.querySelector?.('.ruser-top, .game__meta__players .player.white, .ruser.top');
        const botEl = d.querySelector?.('.ruser-bottom, .game__meta__players .player.black, .ruser.bottom');
        if (topEl && botEl) {
          const readLi = (el) => {
            const link = el.querySelector?.('a.user-link, .text');
            const rEl = el.querySelector?.('rating');
            return {
              name: cleanName(link?.textContent || el.textContent || '').split(/\s+\(/)[0] || null,
              elo: parseElo(rEl?.textContent || el.textContent || ''),
            };
          };
          const explicitWhite = topEl.classList?.contains('white');
          if (explicitWhite) {
            const wP = readLi(topEl);
            const bP = readLi(botEl);
            if (wP.name) meta.White = wP.name;
            if (bP.name) meta.Black = bP.name;
            if (wP.elo) meta.WhiteElo = wP.elo;
            if (bP.elo) meta.BlackElo = bP.elo;
          } else {
            const topP = readLi(topEl);
            const botP = readLi(botEl);
            const bottomIsWhite = boardOrientation !== 'black';
            const wP = bottomIsWhite ? botP : topP;
            const bP = bottomIsWhite ? topP : botP;
            if (wP.name) meta.White = wP.name;
            if (bP.name) meta.Black = bP.name;
            if (wP.elo) meta.WhiteElo = wP.elo;
            if (bP.elo) meta.BlackElo = bP.elo;
          }
        }
      }
    } catch (_) {
      // Safe fallback to defaults if host DOM is unexpected
    }

    return meta;
  }

  /**
   * Reconstruct the game history & cursor state reliably from:
   *   1) Host SAN stream (with optional custom initial FEN)
   *   2) Reset / Rematch check
   *   3) Authoritative 1-ply / 2-ply legal bridge recovery when host list misses or lags
   *   4) Direct start detection when opening from ply 1 without DOM move list
   */
  function reconstructGame(params = {}) {
    const chess = getChess();
    if (!chess) return { ok: false, extractionStatus: 'unavailable', moves: [], startFen: null, cursor: -1 };

    const {
      liveFen,
      prevLiveFen = null,
      hostSans = [],
      hostInitialFen = null,
      prevMoves = [],
      prevStartFen = null,
      prevHeaders = {},
      prevEnded = false,
      completion = null,
      site = 'unknown',
      boardOrientation = 'white',
      doc = null,
    } = params;

    if (!liveFen) {
      return {
        ok: false,
        extractionStatus: 'unavailable',
        moves: prevMoves,
        startFen: prevStartFen || chess.START_FEN,
        headers: prevHeaders,
        cursor: -1,
      };
    }

    const baseMeta = extractHostMetadata(site, doc, boardOrientation);
    const headers = {
      ...baseMeta,
      Event: site === 'chesscom'
        ? (completion?.ended ? 'Chess.com Completed Game' : 'Chess.com Live')
        : (site === 'lichess' ? (completion?.ended ? 'Lichess Completed Game' : 'Lichess Game') : 'Chessio Live'),
    };
    if (completion && completion.result && completion.result !== '*') {
      headers.Result = completion.result;
    }

    const resetCheck = detectGameResetOrRematch({ liveFen, prevMoves, hostSans, prevLiveFen, prevEnded });
    const workingPrevMoves = resetCheck.reset ? [] : prevMoves;
    const workingPrevStart = resetCheck.reset ? chess.START_FEN : (prevStartFen || chess.START_FEN);

    // 1. Authoritative host SAN stream matching
    if (hostSans.length > 0) {
      const tokenText = hostSans.join(' ');
      let parsed = chess.parsePGN(tokenText);
      if ((!parsed || !parsed.ok || parsed.moves.length === 0) && hostInitialFen && !chess.samePosition(hostInitialFen, chess.START_FEN, false)) {
        parsed = chess.parsePGN(`[SetUp "1"]\n[FEN "${hostInitialFen}"]\n\n${tokenText}`);
      } else if ((!parsed || !parsed.moves || parsed.moves.length === 0) && workingPrevStart && !chess.samePosition(workingPrevStart, chess.START_FEN, false)) {
        parsed = chess.parsePGN(`[SetUp "1"]\n[FEN "${workingPrevStart}"]\n\n${tokenText}`);
      }

      if (parsed && parsed.moves && parsed.moves.length > 0) {
        if (chess.samePosition(parsed.finalFen, liveFen, false)) {
          return {
            ok: true,
            extractionStatus: parsed.ok ? 'ok' : 'partial',
            resetReason: resetCheck.reason,
            startFen: parsed.startFen,
            headers: { ...headers, ...(parsed.headers || {}) },
            moves: parsed.moves,
            cursor: -1,
            authoritativeFen: parsed.finalFen,
          };
        }
        // Check if host UI has navigated to an earlier ply in the list
        const navIdx = parsed.moves.findIndex((m) => chess.samePosition(m.fenAfter, liveFen, false));
        if (navIdx >= 0) {
          return {
            ok: true,
            extractionStatus: parsed.ok ? 'ok' : 'partial',
            resetReason: resetCheck.reason,
            startFen: parsed.startFen,
            headers: { ...headers, ...(parsed.headers || {}) },
            moves: parsed.moves,
            cursor: navIdx + 1,
            authoritativeFen: parsed.moves[navIdx].fenAfter,
          };
        }
        if (chess.samePosition(parsed.startFen, liveFen, false)) {
          return {
            ok: true,
            extractionStatus: parsed.ok ? 'ok' : 'partial',
            resetReason: resetCheck.reason,
            startFen: parsed.startFen,
            headers: { ...headers, ...(parsed.headers || {}) },
            moves: parsed.moves,
            cursor: 0,
            authoritativeFen: parsed.startFen,
          };
        }
      }
    }

    // 2. Starting board state
    if (chess.samePosition(liveFen, chess.START_FEN, false)) {
      return {
        ok: true,
        extractionStatus: 'start',
        resetReason: resetCheck.reason,
        startFen: chess.START_FEN,
        headers,
        moves: [],
        cursor: -1,
        authoritativeFen: chess.START_FEN,
      };
    }

    // 3. No move list / lagged move list -> preserve or undo without duplicates if host navigated within workingPrevMoves
    if (workingPrevMoves.length > 0) {
      const existingNav = workingPrevMoves.findIndex((m) => chess.samePosition(m.fenAfter, liveFen, false));
      if (existingNav === workingPrevMoves.length - 1) {
        return {
          ok: true,
          extractionStatus: 'ok',
          resetReason: resetCheck.reason,
          startFen: workingPrevStart,
          headers: { ...prevHeaders, ...headers },
          moves: workingPrevMoves,
          cursor: -1,
          authoritativeFen: workingPrevMoves[existingNav].fenAfter,
        };
      }
      if (existingNav >= 0) {
        return {
          ok: true,
          extractionStatus: 'ok',
          resetReason: resetCheck.reason,
          startFen: workingPrevStart,
          headers: { ...prevHeaders, ...headers },
          moves: workingPrevMoves,
          cursor: existingNav + 1,
          authoritativeFen: workingPrevMoves[existingNav].fenAfter,
        };
      }
    }

    // 4. Bridge 1 or 2 missed moves from anchor position -> liveFen
    const anchorPrev = workingPrevMoves.length > 0
      ? workingPrevMoves[workingPrevMoves.length - 1].fenAfter
      : (resetCheck.reset ? chess.START_FEN : (prevLiveFen || workingPrevStart));

    if (anchorPrev) {
      const bridged = findLegalBridge(anchorPrev, liveFen, 2);
      if (bridged && bridged.length > 0) {
        const nextMoves = workingPrevMoves.slice();
        for (const bm of bridged) {
          nextMoves.push({ ...bm, ply: nextMoves.length + 1 });
        }
        return {
          ok: true,
          extractionStatus: 'ok',
          resetReason: resetCheck.reason,
          startFen: workingPrevStart,
          headers: { ...prevHeaders, ...headers },
          moves: nextMoves,
          cursor: -1,
          authoritativeFen: nextMoves[nextMoves.length - 1].fenAfter,
        };
      }
    }

    // 5. Fallback if site loaded straight onto move 1 or 2 without a move list (test against START_FEN!)
    const fromStart = findLegalBridge(chess.START_FEN, liveFen, 2);
    if (fromStart && fromStart.length > 0 && workingPrevMoves.length === 0) {
      return {
        ok: true,
        extractionStatus: 'ok',
        resetReason: resetCheck.reason || 'new_game',
        startFen: chess.START_FEN,
        headers,
        moves: fromStart,
        cursor: -1,
        authoritativeFen: fromStart[fromStart.length - 1].fenAfter,
      };
    }

    // 6. Unavailable history (honest status; do not fabricate moves)
    if (workingPrevMoves.length === 0) {
      return {
        ok: false,
        extractionStatus: 'unavailable',
        resetReason: resetCheck.reason,
        startFen: liveFen,
        headers,
        moves: [],
        cursor: -1,
        authoritativeFen: liveFen,
      };
    }

    return {
      ok: true,
      extractionStatus: 'partial',
      resetReason: resetCheck.reason,
      startFen: workingPrevStart,
      headers: { ...prevHeaders, ...headers },
      moves: workingPrevMoves,
      cursor: -1,
      authoritativeFen: liveFen,
    };
  }

  ns.moveReader = {
    findLegalBridge,
    detectGameResetOrRematch,
    extractHostMetadata,
    reconstructGame,
  };
})(typeof window !== 'undefined' ? window : globalThis);
