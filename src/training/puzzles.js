// =============================================================================
// src/training/puzzles.js — Tactical & Mate-in-N Puzzle Training Module
// =============================================================================
// Exposed on window.__chessio.puzzles.
// Reuses window.__chessio.chess for legal move execution, SAN/UCI parsing, and
// checkmate validation. Stores puzzle catalog in memory (not chrome.storage)
// and keeps only compact stats & history records for persistence.
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  const THEMES = {
    all: 'All Themes',
    mate_in_n: 'Mate in N (All)',
    mate_in_1: 'Mate in 1',
    mate_in_2: 'Mate in 2',
    mate_in_3: 'Mate in 3',
    fork: 'Fork',
    pin: 'Pin',
    skewer: 'Skewer',
    discovered_attack: 'Discovered Attack',
  };

  const DIFFICULTIES = ['all', 'beginner', 'intermediate', 'advanced'];

  // Curated offline tactical puzzle set covering Mate-in-1/2/3, Pins, Forks,
  // Skewers, and Discovered Attacks across Beginner, Intermediate, and Advanced.
  const CATALOG = [
    {
      id: 'm1_back_rank',
      title: 'Back-Rank Finish',
      theme: 'mate_in_1',
      difficulty: 'beginner',
      fen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1',
      solution: ['d1d8'],
      hint: 'Look at Black\'s trapped king on the 8th rank.',
      explanation: 'Rd8# delivers an immediate back-rank checkmate.',
    },
    {
      id: 'm1_f7_battery',
      title: 'Queen & Bishop Battery',
      theme: 'mate_in_1',
      difficulty: 'beginner',
      fen: 'r1bqkb1r/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4',
      solution: ['h5f7'],
      hint: 'Target the vulnerable f7 square supported by the c4 bishop.',
      explanation: 'Qxf7# wins instantly; the bishop protects the queen on f7.',
    },
    {
      id: 'm1_arabian_corner',
      title: 'Knight & Rook Harmony',
      theme: 'mate_in_1',
      difficulty: 'beginner',
      fen: '2n4k/1R6/5NK1/8/8/8/8/8 w - - 0 1',
      solution: ['b7h7'],
      hint: 'Slide the rook across the 7th rank supported by your king and knight.',
      explanation: 'Rh7# delivers classic Arabian mate guarded by Nf6 and Kg6.',
    },
    {
      id: 'm1_smothered_knight',
      title: 'Smothered Mate',
      theme: 'mate_in_1',
      difficulty: 'intermediate',
      fen: '4k3/8/8/8/6n1/8/6BP/6RK b - - 0 1',
      solution: ['g4f2'],
      hint: 'White\'s own rook, bishop, and pawn trap the king in the corner.',
      explanation: 'Nf2# delivers smothered checkmate; none of White\'s pieces can capture f2.',
    },
    {
      id: 'm2_back_rank_decoy',
      title: 'Back-Rank Decoy',
      theme: 'mate_in_2',
      difficulty: 'intermediate',
      fen: '3r2k1/5ppp/8/8/8/4Q3/5PPP/4R1K1 w - - 0 1',
      solution: ['e3e8', 'd8e8', 'e1e8'],
      hint: 'Force the defending rook off the back rank with a queen sacrifice.',
      explanation: '1. Qe8+! forces 1... Rxe8, allowing 2. Rxe8# back-rank checkmate.',
    },
    {
      id: 'm2_opera_finish',
      title: 'Opera Box Sacrifice',
      theme: 'mate_in_2',
      difficulty: 'intermediate',
      fen: '4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k - 0 15',
      solution: ['b3b8', 'd7b8', 'd1d8'],
      hint: 'Sacrifice the queen on b8 to open the d-file for the rook.',
      explanation: '1. Qb8+! Nxb8 2. Rd8# is the classic Morphy Opera mate.',
    },
    {
      id: 'm2_philidor_smothered',
      title: 'Corner Smothered Combo',
      theme: 'mate_in_2',
      difficulty: 'advanced',
      fen: '6k1/5ppp/1q6/8/8/7n/6PP/5R1K b - - 0 1',
      solution: ['b6g1', 'f1g1', 'h3f2'],
      hint: 'Notice White\'s king cannot take g1 because of the h3 knight.',
      explanation: '1... Qg1+! forces 2. Rxg1, followed by 2... Nf2# smothered mate.',
    },
    {
      id: 'm3_anastasia',
      title: 'Anastasia\'s Mate',
      theme: 'mate_in_3',
      difficulty: 'advanced',
      fen: '5rk1/5ppp/8/5N2/8/7R/5PP1/3Q2K1 w - - 0 1',
      solution: ['f5e7', 'g8h8', 'h3h7', 'h8h7', 'd1h5'],
      hint: 'Check on e7 to lock the king in the corner, then clear the h-file.',
      explanation: '1. Ne7+ Kh8 2. Rxh7+! Kxh7 3. Qh5# completes Anastasia\'s mate.',
    },
    {
      id: 'fork_royal_knight',
      title: 'Knight Royal Fork',
      theme: 'fork',
      difficulty: 'beginner',
      fen: 'k3r3/8/8/3N4/8/8/3PP3/4K3 w - - 0 1',
      solution: ['d5c7'],
      hint: 'Check the cornered king while attacking the rook simultaneously.',
      explanation: 'Nc7+ forks the Black king on a8 and the rook on e8.',
    },
    {
      id: 'fork_pawn_minor',
      title: 'Central Pawn Fork',
      theme: 'fork',
      difficulty: 'beginner',
      fen: 'r1bqk2r/ppp2ppp/3p4/2b1n3/4P3/2PP1N2/PP3PPP/RNBQKB1R w KQkq - 0 1',
      solution: ['d3d4'],
      hint: 'Push a supported central pawn between the active bishop and knight.',
      explanation: 'd4 forks both the c5 bishop and e5 knight safely backed by c3 and Nf3.',
    },
    {
      id: 'fork_queen_check',
      title: 'Queen Rank Check Fork',
      theme: 'fork',
      difficulty: 'intermediate',
      fen: '4k3/pp3ppp/8/8/7n/2P5/PP1P1PPP/3QK3 w - - 0 1',
      solution: ['d1a4'],
      hint: 'Check the uncastled king along a4-e8 while attacking the loose knight on the 4th rank.',
      explanation: 'Qa4+ delivers check to Ke8 and wins the undefended knight on h4.',
    },
    {
      id: 'pin_queen_win',
      title: 'Absolute Queen Pin',
      theme: 'pin',
      difficulty: 'beginner',
      fen: '3rk3/3q4/8/8/P1B5/8/8/3QK3 w - - 0 1',
      solution: ['c4b5'],
      hint: 'Align the bishop with Black\'s queen and king from a defended square.',
      explanation: 'Bb5 pins the queen on d7 to the king on e8, backed by the a4 pawn.',
    },
    {
      id: 'pin_pile_on',
      title: 'Attacking a Pinned Piece',
      theme: 'pin',
      difficulty: 'intermediate',
      fen: '4k3/3r4/8/1B2P3/8/8/8/4K3 w - - 0 1',
      solution: ['e5e6'],
      hint: 'When a piece is absolutely pinned, attack it with a pawn.',
      explanation: 'e6 exploits the b5-e8 pin against the d7 rook.',
    },
    {
      id: 'skewer_bishop_royal',
      title: 'Diagonal Royal Skewer',
      theme: 'skewer',
      difficulty: 'beginner',
      fen: '8/r7/8/2k3B1/8/8/6P1/7K w - - 0 1',
      solution: ['g5e3'],
      hint: 'Check the Black king along the diagonal leading directly through the a7 rook.',
      explanation: 'Be3+ forces the king off the diagonal and wins the a7 rook behind it.',
    },
    {
      id: 'skewer_rook_rank',
      title: 'Rank Skewer',
      theme: 'skewer',
      difficulty: 'intermediate',
      fen: '8/8/8/2k3q1/8/8/R7/4K3 w - - 0 1',
      solution: ['a2a5'],
      hint: 'Check on the 5th rank so the king must abandon the queen behind it.',
      explanation: 'Ra5+ skewers the king on c5 against the undefended queen on g5.',
    },
    {
      id: 'disc_knight_rook',
      title: 'Discovered Check Wins Rook',
      theme: 'discovered_attack',
      difficulty: 'intermediate',
      fen: '4k3/3r4/8/8/8/8/4B3/4R1K1 w - - 0 1',
      solution: ['e2b5'],
      hint: 'Move the e2 bishop off the e-file while attacking the d7 rook.',
      explanation: 'Bb5+ unleashes a discovered check from Re1 and pins/wins the d7 rook.',
    },
    {
      id: 'disc_double_threat_queen',
      title: 'Discovered Attack on Queen',
      theme: 'discovered_attack',
      difficulty: 'advanced',
      fen: '4q1k1/5p2/8/8/4N3/8/8/4R1K1 w - - 0 1',
      solution: ['e4f6'],
      hint: 'Check the king with the knight while unveiling the rook\'s attack on the queen.',
      explanation: 'Nf6+! checks the king and attacks Qe8 simultaneously while uncovering Re1.',
    },
  ];

  function filterCatalog(difficulty = 'all', theme = 'all') {
    const isMateFilter = theme === 'mate_in_n';
    return CATALOG.filter((p) => {
      const diffOk = !difficulty || difficulty === 'all' || p.difficulty === difficulty;
      const themeOk = !theme || theme === 'all'
        ? true
        : isMateFilter
          ? p.theme.startsWith('mate_in_')
          : p.theme === theme;
      return diffOk && themeOk;
    });
  }

  /**
   * Create a puzzle session from a catalog puzzle OR custom FEN.
   */
  function createSession(puzzleOrFen, options = {}) {
    const chess = ns.chess;
    if (!chess) return null;

    let base;
    if (typeof puzzleOrFen === 'string') {
      const parsed = chess.parseFEN(puzzleOrFen);
      if (!parsed) return null;
      const customSol = parseSolutionInput(puzzleOrFen, options.solutionInput);
      base = {
        id: `custom_${Date.now()}`,
        title: options.title || 'Custom Position',
        theme: 'custom',
        difficulty: 'custom',
        fen: chess.generateFEN(parsed),
        solution: customSol,
        hint: options.hint || 'Find the strongest move for the side to play.',
        explanation: 'Custom FEN puzzle position.',
        isCustom: true,
      };
    } else if (puzzleOrFen && typeof puzzleOrFen === 'object') {
      const parsed = chess.parseFEN(puzzleOrFen.fen);
      if (!parsed) return null;
      base = { ...puzzleOrFen, isCustom: !!puzzleOrFen.isCustom };
    } else {
      return null;
    }

    const startTurn = chess.parseFEN(base.fen).turn;
    return {
      ...base,
      startTurn: startTurn === 'w' ? 'white' : 'black',
      currentFen: base.fen,
      moveIndex: 0,
      playedSans: [],
      status: 'playing', // 'playing' | 'solved' | 'failed'
      attempts: 0,
      usedHint: false,
      lastFeedback: base.isCustom && base.solution.length === 0
        ? 'Custom position loaded — play a move or verify with engine.'
        : `${startTurn === 'w' ? 'White' : 'Black'} to move — find the winning continuation.`,
    };
  }

  /**
   * Parse optional custom solution string ("Nf3, d5" or "g1f3 d7d5") into validated UCI array.
   */
  function parseSolutionInput(startFen, rawInput) {
    const chess = ns.chess;
    if (!chess || !rawInput || typeof rawInput !== 'string') return [];
    const tokens = rawInput.trim().split(/[\s,;]+/).filter(Boolean);
    const out = [];
    let curFen = startFen;
    for (const tok of tokens) {
      const res = chess.makeMove(curFen, tok);
      if (!res) break;
      out.push(res.uci);
      curFen = res.fen;
    }
    return out;
  }

  /**
   * Submit a candidate user move (UCI or SAN) to the active puzzle session.
   * Handles multi-move automatic opponent replies, promotion normalization,
   * and open custom positions with optional engine fallback move checking.
   */
  function submitMove(session, uciOrSan, options = {}) {
    const chess = ns.chess;
    if (!session || !chess || session.status === 'solved') {
      return { session, accepted: false, solved: false, reason: 'Session inactive' };
    }

    const parsed = chess.parseFEN(session.currentFen);
    if (!parsed) return { session, accepted: false, solved: false, reason: 'Invalid FEN' };

    // Try exact move first, or auto-queen promotion if user clicked pawn promo squares without specifying promo
    let res = chess.makeMove(session.currentFen, uciOrSan);
    if (!res && typeof uciOrSan === 'string' && /^[a-h][1-8][a-h][1-8]$/i.test(uciOrSan.trim())) {
      res = chess.makeMove(session.currentFen, `${uciOrSan.trim().toLowerCase()}q`);
    }

    if (!res) {
      return {
        session: { ...session, lastFeedback: `Illegal move "${uciOrSan}" for this position.` },
        accepted: false,
        solved: false,
        illegal: true,
        reason: 'Illegal move',
      };
    }

    const expectedUci = Array.isArray(session.solution) && session.solution.length > session.moveIndex
      ? session.solution[session.moveIndex]
      : null;

    // Open Custom FEN without predefined solution: grade against Stockfish best move if supplied
    if (!expectedUci && session.isCustom) {
      const bestEngineUci = options.engineBestMove ? String(options.engineBestMove).toLowerCase() : null;
      if (bestEngineUci) {
        const isBest = res.uci === bestEngineUci || chess.isCheckmate(res.state);
        const nextStatus = isBest ? 'solved' : 'playing';
        return {
          session: {
            ...session,
            currentFen: isBest ? res.fen : session.currentFen,
            playedSans: isBest ? [...session.playedSans, res.san] : session.playedSans,
            attempts: session.attempts + 1,
            status: nextStatus,
            lastFeedback: isBest
              ? `Solved! ${res.san} matches the top engine move.`
              : `Not the top engine move (${res.san}). Keep looking or click Solution.`,
          },
          accepted: isBest,
          solved: isBest,
          moveSan: res.san,
        };
      }
      // Sandbox move in custom position when no engine check requested yet
      return {
        session: {
          ...session,
          currentFen: res.fen,
          playedSans: [...session.playedSans, res.san],
          lastFeedback: `Played ${res.san}.`,
        },
        accepted: true,
        solved: false,
        moveSan: res.san,
      };
    }

    // Check against curated / custom puzzle solution (accept immediate mate-in-1 alternatives too!)
    const matchesExpected = res.uci === expectedUci;
    const immediateMateFinalStep = session.moveIndex === session.solution.length - 1 && chess.isCheckmate(res.state);
    if (!matchesExpected && !immediateMateFinalStep) {
      return {
        session: {
          ...session,
          attempts: session.attempts + 1,
          status: 'failed',
          lastFeedback: `Incorrect: ${res.san} misses the winning tactical continuation. Try again!`,
        },
        accepted: false,
        solved: false,
        wrongMove: true,
        moveSan: res.san,
      };
    }

    // Move matched! Advance position and play opponent's forced reply if any remains
    let nextFen = res.fen;
    let nextIdx = session.moveIndex + 1;
    const nextSans = [...session.playedSans, res.san];
    let autoReplySan = null;

    if (nextIdx < session.solution.length) {
      const replyUci = session.solution[nextIdx];
      const replyRes = chess.makeMove(nextFen, replyUci);
      if (replyRes) {
        nextFen = replyRes.fen;
        nextSans.push(replyRes.san);
        autoReplySan = replyRes.san;
        nextIdx++;
      }
    }

    const solved = nextIdx >= session.solution.length || chess.isCheckmate(nextFen);
    return {
      session: {
        ...session,
        currentFen: nextFen,
        moveIndex: nextIdx,
        playedSans: nextSans,
        status: solved ? 'solved' : 'playing',
        lastFeedback: solved
          ? `Solved! ${session.explanation}`
          : `Good find (${res.san})${autoReplySan ? ` · Opponent plays ${autoReplySan}` : ''}. Find the next move!`,
      },
      accepted: true,
      solved,
      moveSan: res.san,
      autoReplySan,
    };
  }

  /**
   * Compute updated persistent puzzle statistics cleanly.
   */
  function applyResultToStats(prevStats, puzzle, solved) {
    const base = {
      solved: 0,
      failed: 0,
      streak: 0,
      bestStreak: 0,
      solvedIds: [],
      recent: [],
      ...(prevStats || {}),
    };
    const solvedIds = Array.isArray(base.solvedIds) ? base.solvedIds.slice() : [];
    const recent = Array.isArray(base.recent) ? base.recent.slice() : [];

    let nextSolved = base.solved;
    let nextFailed = base.failed;
    let nextStreak = base.streak;
    let nextBest = base.bestStreak;

    if (solved) {
      nextSolved++;
      nextStreak++;
      if (nextStreak > nextBest) nextBest = nextStreak;
      if (puzzle && puzzle.id && !solvedIds.includes(puzzle.id)) {
        solvedIds.push(puzzle.id);
      }
    } else {
      nextFailed++;
      nextStreak = 0;
    }

    if (puzzle) {
      recent.unshift({
        id: puzzle.id || 'custom',
        title: puzzle.title || 'Custom',
        theme: puzzle.theme || 'custom',
        difficulty: puzzle.difficulty || 'custom',
        solved: !!solved,
        ts: Date.now(),
      });
    }

    return {
      solved: nextSolved,
      failed: nextFailed,
      streak: nextStreak,
      bestStreak: nextBest,
      solvedIds: solvedIds.slice(-100),
      recent: recent.slice(0, 25),
    };
  }

  ns.puzzles = {
    THEMES,
    DIFFICULTIES,
    CATALOG,
    filterCatalog,
    createSession,
    parseSolutionInput,
    submitMove,
    applyResultToStats,
  };
})(typeof window !== 'undefined' ? window : globalThis);
