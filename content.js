// =============================================================================
// content.js — Content Script (Chess.com & Lichess DOM Scraper + UI Injector)
// =============================================================================
// This content script is injected into chess.com and lichess.org pages.
// It performs three main tasks:
//   1. Detects the chess site and scrapes the board state into FEN notation
//   2. Watches for board changes via MutationObserver
//   3. Injects the Shadow DOM UI overlay and feeds it engine results
//
// ┌─────────────────────────────────────────────────────────────────────────────┐
// │  HOW TO CUSTOMIZE FOR OTHER CHESS SITES                                   │
// │                                                                           │
// │  1. Add a new site config object (like CHESSCOM_CONFIG or LICHESS_CONFIG) │
// │  2. Implement an adapter function (like extractFEN_ChessCom)              │
// │  3. Add the site detection logic in detectSite()                          │
// │  4. Update manifest.json with the new site's URL pattern                  │
// └─────────────────────────────────────────────────────────────────────────────┘
// =============================================================================

(function () {
  'use strict';

  // Prevent double-injection
  if (window.__chessAssistantLoaded) return;
  window.__chessAssistantLoaded = true;

  // ===========================================================================
  // CONFIGURATION — Site-specific DOM selectors
  // ===========================================================================
  // ┌─────────────────────────────────────────────────────────────────────────┐
  // │  MODIFY THESE SELECTORS when the chess site updates their DOM.         │
  // │  Each config object maps CSS selectors to board concepts.              │
  // └─────────────────────────────────────────────────────────────────────────┘

  /**
   * Chess.com Configuration
   *
   * Chess.com uses a <wc-chess-board> or <chess-board> custom element.
   * Pieces are <div> elements with two key CSS classes:
   *   - Piece identity: two-letter code like "wp" (white pawn), "bk" (black king)
   *   - Square position: "square-XY" where X=file(1-8) and Y=rank(1-8)
   *
   * Example piece element:
   *   <div class="piece wp square-14" style="..."></div>
   *   → White pawn on d1 (file 1, rank 4... wait, square-14 = file 1, rank 4 → a4)
   *
   * The "square-XY" class encodes:
   *   X = file number (1=a, 2=b, ..., 8=h)
   *   Y = rank number (1-8, from White's perspective)
   */
  const CHESSCOM_CONFIG = {
    // The board container element
    boardSelector: 'wc-chess-board, chess-board, .board',

    // Individual piece elements within the board
    pieceSelector: '.piece',

    // Regex to extract piece type from class list (case-insensitive)
    // Matches: wp, wn, wb, wr, wq, wk, bp, bn, bb, br, bq, bk (any case)
    pieceClassPattern: /\b([wb])([prnbqk])\b/i,

    // Regex to extract square coordinates from class list
    // Matches: square-11 through square-88
    squareClassPattern: /\bsquare-(\d)(\d)\b/,

    // How to detect if the board is flipped (Black's perspective)
    // Chess.com adds a "flipped" class to the board element
    isFlipped: (boardEl) => {
      return !!(
        boardEl &&
        ((boardEl.classList && boardEl.classList.contains('flipped')) ||
          (typeof boardEl.hasAttribute === 'function' && boardEl.hasAttribute('flipped')) ||
          (typeof boardEl.getAttribute === 'function' && boardEl.getAttribute('data-flipped') === 'true'))
      );
    },
  };

  /**
   * Lichess Configuration
   *
   * Lichess uses the Chessground library with a <cg-board> element.
   * Pieces are <piece> elements with semantic CSS classes:
   *   - Color: "white" or "black"
   *   - Type: "king", "queen", "rook", "bishop", "knight", "pawn"
   *
   * Positioning is done via CSS transform on each piece element:
   *   transform: translate(X, Y)
   * where X and Y are percentages or pixel values mapping to board squares.
   *
   * Example piece element:
   *   <piece class="white king" style="transform: translate(400%, 0%)"></piece>
   *   → White king, position depends on board dimensions
   *
   * Square size is typically 12.5% of board width (100% / 8 = 12.5%)
   */
  const LICHESS_CONFIG = {
    // The board container element
    boardSelector: 'cg-board',

    // Individual piece elements
    pieceSelector: 'piece',

    // Map Lichess color class names to FEN color codes
    colorClasses: {
      white: 'w',
      black: 'b',
    },

    // Map Lichess piece type class names to FEN piece codes
    typeClasses: {
      king: 'k',
      queen: 'q',
      rook: 'r',
      bishop: 'b',
      knight: 'n',
      pawn: 'p',
    },

    // How to detect if the board is flipped
    // Lichess adds "orientation-black" class to a parent container
    isFlipped: () => {
      const container = document.querySelector('.cg-wrap');
      if (container) {
        return container.classList.contains('orientation-black');
      }
      return false;
    },
  };

  // ===========================================================================
  // SITE DETECTION
  // ===========================================================================

  /**
   * Detect which chess site we're on based on the hostname.
   * @returns {"chesscom"|"lichess"|null}
   */
  function detectSite() {
    const host = window.location.hostname;

    if (host.includes('chess.com')) return 'chesscom';
    if (host.includes('lichess.org')) return 'lichess';

    // ┌───────────────────────────────────────────────────────────────────────┐
    // │  ADD NEW SITES HERE:                                                 │
    // │  if (host.includes('chess24.com')) return 'chess24';                  │
    // └───────────────────────────────────────────────────────────────────────┘

    return null;
  }

  // ===========================================================================
  // FEN EXTRACTION — Chess.com
  // ===========================================================================

  /**
   * Extract the board position from Chess.com's DOM and return a FEN string.
   *
   * @returns {string|null} FEN string or null if board not found
   *
   * How it works:
   *   1. Find the board container (<wc-chess-board> or <chess-board>)
   *   2. Query all piece elements (.piece)
   *   3. For each piece, extract:
   *      - The piece type from its CSS classes (e.g., "wp" → white pawn)
   *      - The square from its "square-XY" class (e.g., "square-15" → a5)
   *   4. Build an 8x8 grid and convert to FEN notation
   */
  /**
   * Find all piece elements on Chess.com by searching multiple DOM locations.
   * Chess.com's <wc-chess-board> may place .piece elements in the light DOM,
   * inside a shadow root, or as deeply nested children.
   *
   * @param {Element} boardEl - The board container element
   * @returns {NodeList|Array} Collection of piece elements
   */
  function findChessComPieces(boardEl) {
    let pieces;

    // Strategy 1: Query the board element's light DOM directly
    pieces = boardEl.querySelectorAll('.piece');
    if (pieces.length > 0) {
      return pieces;
    }

    // Strategy 2: Query inside the shadow root (if open)
    if (boardEl.shadowRoot) {
      pieces = boardEl.shadowRoot.querySelectorAll('.piece');
      if (pieces.length > 0) {
        return pieces;
      }
    }

    // Strategy 3: Search globally on the document
    pieces = document.querySelectorAll('.piece');
    if (pieces.length > 0) {
      return pieces;
    }

    // Strategy 4: Try alternative selectors
    pieces = document.querySelectorAll('[class*="piece"][class*="square-"]');
    if (pieces.length > 0) {
      return pieces;
    }

    return [];
  }

  /** Flag to log piece debug info once */
  let _pieceDebugLogged = false;

  /**
   * Extract the board position from Chess.com's DOM and return a FEN string.
   */
  function extractFEN_ChessCom() {
    const config = CHESSCOM_CONFIG;
    const boardEl = document.querySelector(config.boardSelector);
    if (!boardEl) {
      console.warn('[Chess Assistant] Board element not found');
      return null;
    }

    // Initialize empty 8x8 board (rank 8 at index 0, rank 1 at index 7)
    const board = Array.from({ length: 8 }, () => Array(8).fill(null));

    // Find pieces using multiple search strategies
    const pieces = findChessComPieces(boardEl);
    if (pieces.length === 0) {
      console.warn('[Chess Assistant] No pieces found');
      return null;
    }

    // Debug: log ALL piece class names once so we can diagnose detection issues
    if (!_pieceDebugLogged) {
      _pieceDebugLogged = true;
      console.log('[Chess Assistant] DEBUG — Found', pieces.length, 'piece elements:');
      for (let i = 0; i < pieces.length; i++) {
        const el = pieces[i];
        console.log(`  [${i}] tag=${el.tagName} class="${el.className}" style="${el.style.cssText.substring(0, 80)}"`);
      }
    }

    let placedCount = 0;

    for (const pieceEl of pieces) {
      const classList = pieceEl.className;

      // === Extract piece identity ===
      // Try the standard pattern first (case-insensitive): wp, bk, etc.
      let color = null;
      let type = null;

      const pieceMatch = classList.match(config.pieceClassPattern);
      if (pieceMatch) {
        color = pieceMatch[1].toLowerCase(); // 'w' or 'b'
        type = pieceMatch[2].toLowerCase();  // 'p', 'r', 'n', 'b', 'q', 'k'
      }

      // Fallback: check data-piece attribute (e.g., data-piece="wK" or "bP")
      if (!color || !type) {
        const dataPiece = pieceEl.getAttribute('data-piece') || pieceEl.dataset?.piece;
        if (dataPiece && dataPiece.length >= 2) {
          const dp = dataPiece.toLowerCase();
          if ((dp[0] === 'w' || dp[0] === 'b') && 'prnbqk'.includes(dp[1])) {
            color = dp[0];
            type = dp[1];
          }
        }
      }

      if (!color || !type) continue;

      // === Extract square position ===
      let file = -1, rank = -1;

      // Method 1: "square-XY" class (e.g., "square-14" → file 1, rank 4)
      const squareMatch = classList.match(config.squareClassPattern);
      if (squareMatch) {
        file = parseInt(squareMatch[1], 10) - 1; // 0-indexed (0=a, 7=h)
        rank = parseInt(squareMatch[2], 10) - 1; // 0-indexed (0=rank1, 7=rank8)
      }

      // Method 2: CSS transform fallback — translate(X%, Y%) or translate3d
      if (file < 0 || rank < 0) {
        const transform = pieceEl.style.transform || '';
        const cssText = pieceEl.style.cssText || '';
        const src = transform || cssText;
        if (src) {
          const txMatch = src.match(
            /translate(?:3d)?\(\s*([\d.]+)%\s*,\s*([\d.]+)%/
          );
          if (txMatch) {
            file = Math.round(parseFloat(txMatch[1]) / 12.5);
            rank = 7 - Math.round(parseFloat(txMatch[2]) / 12.5);
          }
        }
      }

      // Method 3: CSS left/top percentage fallback
      if (file < 0 || rank < 0) {
        const left = parseFloat(pieceEl.style.left);
        const top = parseFloat(pieceEl.style.top);
        if (!isNaN(left) && !isNaN(top)) {
          file = Math.round(left / 12.5);
          rank = 7 - Math.round(top / 12.5);
        }
      }

      if (file < 0 || file > 7 || rank < 0 || rank > 7) continue;

      // Place piece on the board
      const row = 7 - rank;
      const col = file;

      const fenChar = color === 'w' ? type.toUpperCase() : type.toLowerCase();
      board[row][col] = fenChar;
      placedCount++;
    }

    if (placedCount === 0) {
      console.warn('[Chess Assistant] Found piece elements but could not place any');
      return null;
    }

    return boardToFEN(board);
  }

  // ===========================================================================
  // FEN EXTRACTION — Lichess
  // ===========================================================================

  /**
   * Extract the board position from Lichess's DOM and return a FEN string.
   *
   * @returns {string|null} FEN string or null if board not found
   *
   * How it works:
   *   1. Find the Chessground board container (<cg-board>)
   *   2. Query all <piece> elements
   *   3. For each piece:
   *      - Determine color from "white"/"black" class
   *      - Determine type from "king"/"queen"/etc. class
   *      - Calculate square from CSS transform: translate(X, Y)
   *        where each square = 12.5% (or 1/8 of the board)
   *   4. Build an 8x8 grid and convert to FEN notation
   */
  function extractFEN_Lichess() {
    const config = LICHESS_CONFIG;
    const boardEl = document.querySelector(config.boardSelector);
    if (!boardEl) return null;

    // Initialize empty 8x8 board
    const board = Array.from({ length: 8 }, () => Array(8).fill(null));

    // Get board dimensions for coordinate calculation
    const boardRect = boardEl.getBoundingClientRect();
    const squareWidth = boardRect.width / 8;
    const squareHeight = boardRect.height / 8;

    if (squareWidth === 0 || squareHeight === 0) return null;

    const isFlipped = config.isFlipped();

    // Query all piece elements
    const pieces = boardEl.querySelectorAll(config.pieceSelector);
    if (pieces.length === 0) return null;

    for (const pieceEl of pieces) {
      // Skip ghost/phantom pieces (used during drag animations)
      if (pieceEl.classList.contains('ghost') || pieceEl.cgDragging) continue;

      // Determine piece color
      let color = null;
      for (const [className, code] of Object.entries(config.colorClasses)) {
        if (pieceEl.classList.contains(className)) {
          color = code;
          break;
        }
      }
      if (!color) continue;

      // Determine piece type
      let type = null;
      for (const [className, code] of Object.entries(config.typeClasses)) {
        if (pieceEl.classList.contains(className)) {
          type = code;
          break;
        }
      }
      if (!type) continue;

      // Calculate square from CSS transform
      const transform = pieceEl.style.transform;
      if (!transform) continue;

      // Parse transform: translate(Xpx, Ypx) or translate(X%, Y%)
      const translateMatch = transform.match(
        /translate\(\s*(-?[\d.]+)(px|%)\s*,\s*(-?[\d.]+)(px|%)\s*\)/
      );
      if (!translateMatch) continue;

      let xVal = parseFloat(translateMatch[1]);
      let yVal = parseFloat(translateMatch[3]);
      const xUnit = translateMatch[2];
      const yUnit = translateMatch[4];

      // Convert to file/rank indices
      let file, rank;

      if (xUnit === '%') {
        // Percentage-based positioning (each square = 12.5%)
        file = Math.round(xVal / 12.5);
        rank = Math.round(yVal / 12.5);
      } else {
        // Pixel-based positioning
        file = Math.round(xVal / squareWidth);
        rank = Math.round(yVal / squareHeight);
      }

      // If board is flipped, invert coordinates
      if (isFlipped) {
        file = 7 - file;
        rank = 7 - rank;
      }

      // Clamp to valid range
      file = Math.max(0, Math.min(7, file));
      rank = Math.max(0, Math.min(7, rank));

      // In Lichess (non-flipped): rank 0 in transform = rank 8 on board
      // Board array: row 0 = rank 8
      const row = rank;
      const col = file;

      const fenChar = color === 'w' ? type.toUpperCase() : type.toLowerCase();
      board[row][col] = fenChar;
    }

    return boardToFEN(board);
  }

  // ===========================================================================
  // FEN CONVERSION UTILITY
  // ===========================================================================

  // ===========================================================================
  // CHESS RULES, DEEP DOM QUERY & TURN DETECTION HELPERS
  // ===========================================================================

  let prevBoardGrid = null;

  function chessApi() {
    return (window.__chessio && window.__chessio.chess) || null;
  }

  /**
   * Query elements matching a CSS selector across light DOM and open Shadow DOMs.
   */
  function queryAllDeep(selector, root = document) {
    const results = [];
    const seen = new Set();

    function walk(node) {
      if (!node || !node.querySelectorAll) return;
      try {
        node.querySelectorAll(selector).forEach((el) => {
          if (!seen.has(el)) {
            seen.add(el);
            results.push(el);
          }
        });
        const all = node.querySelectorAll('*');
        for (let i = 0; i < all.length; i++) {
          if (all[i].shadowRoot) {
            walk(all[i].shadowRoot);
          }
        }
      } catch (_) { /* ignore invalid selector */ }
    }

    walk(root);
    return results;
  }

  function isPieceColor(ch, color) {
    if (!ch) return false;
    return color === 'w' ? ch === ch.toUpperCase() : ch === ch.toLowerCase();
  }

  function cloneBoard(board) {
    return board.map((r) => r.slice());
  }

  function boardPlacementString(board) {
    const api = chessApi();
    if (api) return api.boardToPlacement(board);
    const ranks = [];
    for (let row = 0; row < 8; row++) {
      let rankStr = '';
      let emptyCount = 0;
      for (let col = 0; col < 8; col++) {
        if (!board[row][col]) emptyCount++;
        else {
          if (emptyCount > 0) { rankStr += emptyCount; emptyCount = 0; }
          rankStr += board[row][col];
        }
      }
      if (emptyCount > 0) rankStr += emptyCount;
      ranks.push(rankStr);
    }
    return ranks.join('/');
  }

  function isKingInCheck(board, kingColor) {
    const api = chessApi();
    return api ? api.isInCheck(board, kingColor) : false;
  }

  function isMoveLegalForFEN(fen, uciMove) {
    const api = chessApi();
    if (api) return api.isLegalMove(fen, uciMove);
    return !!(fen && uciMove && uciMove !== '(none)' && uciMove.length >= 4);
  }

  const SAN_TOKEN_RE = /^(?:O-O(?:-O)?|0-0(?:-0)?|[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?[+#!?]*)$/;
  const MOVE_LIST_ROOTS = 'wc-simple-move-list, wc-move-list, .move-list-component, .vertical-move-list-component, .vertical-move-list, .move-list, [data-cy="move-list"], .analysis-view-movelist, l4x, .tview2, .analyse__moves, rm6';

  function isInsideVariation(el) {
    return !!(el && typeof el.closest === 'function' && el.closest('.move-variation, .branch, .secondary-moves, wc-move-variation, lines, .lines, interrupt, .comment'));
  }

  /**
   * Read the authoritative ply count from Chess.com / Lichess move lists,
   * piercing open Shadow DOMs and respecting selected/active move navigation.
   * Returns null if no move list nodes are found.
   */
  function detectPlyFromMoveHistory(site) {
    // 1) Selected/active move node with explicit data-ply (position navigation)
    const activePlyNodes = queryAllDeep('[data-ply].selected, [data-ply].active, [data-ply].a1t').filter((n) => !isInsideVariation(n));
    for (const el of activePlyNodes) {
      const ply = parseInt(el.getAttribute('data-ply'), 10);
      if (!isNaN(ply) && ply > 0) return ply;
    }

    // 2) Explicit [data-ply] across move list containers (prefer main-line move lists)
    const listRoots = queryAllDeep(MOVE_LIST_ROOTS);
    const searchRoots = listRoots.length > 0 ? listRoots : [document];

    let maxPly = 0;
    for (const root of searchRoots) {
      const plyEls = queryAllDeep('[data-ply]', root).filter((n) => !isInsideVariation(n));
      for (const el of plyEls) {
        const ply = parseInt(el.getAttribute('data-ply'), 10);
        if (!isNaN(ply) && ply > maxPly) maxPly = ply;
      }
    }
    if (maxPly > 0) return maxPly;

    // 3) Count individual SAN ply nodes inside Chess.com / Lichess move lists
    //    (carefully avoiding move-pair row wrappers so incomplete pairs count as 1!)
    if (site === 'chesscom') {
      const plySelectors = [
        '.main-line-ply',
        '.node-highlight-content',
        '.move-text-component',
        '[data-node]',
        '.white-move, .black-move',
        '.ply',
      ];
      for (const root of searchRoots) {
        for (const sel of plySelectors) {
          const nodes = queryAllDeep(sel, root).filter((n) => !isInsideVariation(n));
          if (nodes.length > 0) {
            const selIdx = nodes.findIndex((n) => n.classList.contains('selected') || n.closest?.('.selected'));
            return selIdx >= 0 ? selIdx + 1 : nodes.length;
          }
        }

        // Fallback: parse raw SAN tokens from move-list text (handles "1. e4 e5 2. Nf3")
        const rawText = ((root.shadowRoot ? root.shadowRoot.textContent : root.textContent) || '')
          .replace(/\{[^}]*\}/g, ' ')
          .replace(/\([^)]*\)/g, ' ');
        const tokens = rawText.trim().split(/\s+/).filter((t) => SAN_TOKEN_RE.test(t));
        if (tokens.length > 0) return tokens.length;
      }
    }

    if (site === 'lichess') {
      const lichessMoves = queryAllDeep('l4x kwdb, .tview2 kwdb, .analyse__moves kwdb, rm6 kwdb, l4x move, .tview2 move')
        .filter((n) => !isInsideVariation(n));
      if (lichessMoves.length > 0) {
        const activeIdx = lichessMoves.findIndex((el) => el.classList.contains('a1t') || el.classList.contains('active'));
        return activeIdx >= 0 ? activeIdx + 1 : lichessMoves.length;
      }
    }

    return null;
  }

  /**
   * Extract ordered SAN move tokens from host Chess.com / Lichess move lists.
   * Normalizes Unicode figurines (♘->N) AND Chess.com CSS icon-font figurines
   * ([data-figurine], .icon-font-chess) while excluding sub-variations & badges.
   */
  const FIGURINE_CLASS_MAP = {
    king: 'K',
    queen: 'Q',
    rook: 'R',
    bishop: 'B',
    knight: 'N',
  };

  function normalizeFigurineSAN(raw) {
    if (!raw || typeof raw !== 'string') return '';
    return raw
      .trim()
      .replace(/^\d+\.+/, '')
      .replace(/♔|♚/g, 'K')
      .replace(/♕|♛/g, 'Q')
      .replace(/♖|♜/g, 'R')
      .replace(/♗|♝/g, 'B')
      .replace(/♘|♞/g, 'N')
      .replace(/^0-0-0/, 'O-O-O')
      .replace(/^0-0/, 'O-O')
      .replace(/^([KQRBN])\1(?=[a-h1-8x])/, '$1')
      .replace(/[!?]+$/g, '');
  }

  function extractTextWithFigurines(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || node.textContent || '';

    const cls = typeof node.className === 'string' ? node.className : '';
    if (/(^|\s)(move-eval|eval|classification|icon-classification|clock|time|comment|badge|move-variation|secondary-moves)(\s|$)/.test(cls)) {
      return '';
    }

    const childNodes = node.childNodes;
    if (!childNodes || childNodes.length === 0) {
      let ownFig = typeof node.getAttribute === 'function' ? (node.getAttribute('data-figurine') || '') : '';
      if (!ownFig && /icon-font-chess|figurine/i.test(cls)) {
        for (const [k, letter] of Object.entries(FIGURINE_CLASS_MAP)) {
          if (cls.toLowerCase().includes(k)) { ownFig = letter; break; }
        }
      }
      const txt = node.textContent || '';
      if (ownFig && ownFig !== 'P' && !txt.trim().startsWith(ownFig)) {
        return `${ownFig}${txt}`;
      }
      return txt;
    }

    let ownFig = typeof node.getAttribute === 'function' ? (node.getAttribute('data-figurine') || '') : '';
    if (!ownFig && /icon-font-chess|figurine/i.test(cls)) {
      for (const [k, letter] of Object.entries(FIGURINE_CLASS_MAP)) {
        if (cls.toLowerCase().includes(k)) { ownFig = letter; break; }
      }
    }

    let combined = '';
    for (let i = 0; i < childNodes.length; i++) {
      combined += extractTextWithFigurines(childNodes[i]);
    }
    if (ownFig && ownFig !== 'P' && !combined.trim().startsWith(ownFig)) {
      return `${ownFig}${combined}`;
    }
    return combined;
  }

  function parseCandidateSANToken(el) {
    const raw = extractTextWithFigurines(el);
    if (!raw) return null;
    for (const part of raw.trim().split(/\s+/)) {
      const clean = normalizeFigurineSAN(part);
      if (SAN_TOKEN_RE.test(clean)) return clean;
    }
    return null;
  }

  function extractHostInitialFEN(site) {
    const chess = chessApi();
    if (!chess) return null;
    const fenSelectors = site === 'chesscom'
      ? ['[data-initial-fen]', '[data-setup-fen]', 'input.copy-fen-input', 'input[aria-label*="FEN" i]']
      : ['[data-initial-fen]', 'input.copyable[value*="/"]', '.analyse__underboard input[value*="/"]'];
    for (const sel of fenSelectors) {
      const el = document.querySelector?.(sel);
      if (!el) continue;
      const cand = (el.getAttribute?.('data-initial-fen') || el.getAttribute?.('data-setup-fen') || el.value || '').trim();
      if (cand && chess.parseFEN(cand)) return chess.generateFEN(chess.parseFEN(cand));
    }
    return null;
  }

  function extractHostSANMoves(site) {
    const listRoots = queryAllDeep(MOVE_LIST_ROOTS);
    const searchRoots = listRoots.length > 0 ? listRoots : [document];
    const tokens = [];

    if (site === 'chesscom') {
      const plySelectors = [
        '.main-line-ply',
        '.node-highlight-content',
        '.move-text-component',
        '[data-node]',
        '[data-ply]',
        '.white-move, .black-move',
        '.ply',
      ];
      for (const root of searchRoots) {
        let foundNodes = [];
        for (const sel of plySelectors) {
          const nodes = queryAllDeep(sel, root).filter((n) => !isInsideVariation(n));
          if (nodes.length > 0) {
            foundNodes = nodes;
            break;
          }
        }
        if (foundNodes.length > 0) {
          for (const n of foundNodes) {
            const san = parseCandidateSANToken(n);
            if (san) tokens.push(san);
          }
          if (tokens.length > 0) return tokens;
        }
        const rawText = ((root.shadowRoot ? root.shadowRoot.textContent : root.textContent) || '')
          .replace(/\{[^}]*\}/g, ' ')
          .replace(/\([^)]*\)/g, ' ');
        for (const part of rawText.trim().split(/\s+/)) {
          const clean = normalizeFigurineSAN(part);
          if (SAN_TOKEN_RE.test(clean)) tokens.push(clean);
        }
        if (tokens.length > 0) return tokens;
      }
    }

    if (site === 'lichess') {
      const lichessMoves = queryAllDeep('l4x kwdb, .tview2 kwdb, .analyse__moves kwdb, rm6 kwdb, l4x move, .tview2 move')
        .filter((n) => !isInsideVariation(n));
      for (const el of lichessMoves) {
        const san = parseCandidateSANToken(el);
        if (san) tokens.push(san);
      }
      if (tokens.length > 0) return tokens;
    }

    return tokens;
  }

  function detectHostResultTag(site) {
    const pathUrl = (typeof window !== 'undefined' && window.location && window.location.pathname) || '';
    const isReviewUrl = site === 'chesscom'
      ? /\/(analysis\/game|game\/(live|daily|computer))\//.test(pathUrl)
      : /\/([a-zA-Z0-9]{8}|study)\b/.test(pathUrl);

    const selectors = site === 'chesscom'
      ? '.game-over-header, .game-over-modal-content, .game-over-header-component, .result-row, .game-result, .review-panel, .game-review-header, [data-cy="game-over"]'
      : '.result-wrap, .rcontrols .result, l4x result, .tview2 result, .status';

    const nodes = queryAllDeep(selectors);
    let combined = '';
    for (const n of nodes) {
      combined += ` ${n.textContent || ''}`;
    }
    const text = combined.trim();
    if (!text && !/\/analysis\/game\//.test(pathUrl)) {
      return null;
    }

    if (/\b1-0\b/.test(text) || /white\s+won|white\s+wins/i.test(text)) {
      return { ended: true, result: '1-0', winner: 'white', reason: 'game_over', isReviewUrl };
    }
    if (/\b0-1\b/.test(text) || /black\s+won|black\s+wins/i.test(text)) {
      return { ended: true, result: '0-1', winner: 'black', reason: 'game_over', isReviewUrl };
    }
    if (/\b(1\/2-1\/2|½-½)\b/.test(text) || /\bdraw\b|\bstalemate\b|\bagreement\b|\brepetition\b/i.test(text)) {
      return { ended: true, result: '1/2-1/2', winner: 'draw', reason: 'draw', isReviewUrl };
    }
    if (nodes.length > 0 || /\/analysis\/game\//.test(pathUrl)) {
      return { ended: true, result: '*', winner: null, reason: /\/analysis\/game\//.test(pathUrl) ? 'review' : 'game_over', isReviewUrl };
    }
    return null;
  }

  function detectGameCompletion(fen) {
    const chess = chessApi();
    const targetFen = fen || lastFEN;
    const hostTag = detectHostResultTag(detectSite());
    if (chess && targetFen) {
      const state = chess.parseFEN(targetFen);
      if (state) {
        if (chess.isCheckmate(state)) {
          const winner = state.turn === 'b' ? 'white' : 'black';
          const result = winner === 'white' ? '1-0' : '0-1';
          return {
            ended: true,
            terminal: true,
            reason: 'checkmate',
            winner,
            result,
            label: `Checkmate — ${winner === 'white' ? 'White' : 'Black'} wins (${result})`,
          };
        }
        if (chess.isStalemate(state)) {
          return {
            ended: true,
            terminal: true,
            reason: 'stalemate',
            winner: 'draw',
            result: '1/2-1/2',
            label: 'Stalemate — Draw (½-½)',
          };
        }
        if (chess.isInsufficientMaterial(state)) {
          return {
            ended: true,
            terminal: true,
            reason: 'insufficient',
            winner: 'draw',
            result: '1/2-1/2',
            label: 'Draw — Insufficient Material (½-½)',
          };
        }
      }
    }
    if (hostTag && hostTag.ended) {
      const who = hostTag.winner === 'white'
        ? 'White wins (1-0)'
        : hostTag.winner === 'black'
          ? 'Black wins (0-1)'
          : hostTag.winner === 'draw'
            ? 'Draw (½-½)'
            : 'Completed Game';
      return {
        ended: true,
        terminal: false,
        reason: hostTag.reason,
        winner: hostTag.winner,
        result: hostTag.result,
        label: who,
      };
    }
    return {
      ended: false,
      terminal: false,
      reason: null,
      winner: null,
      result: '*',
      label: null,
    };
  }

  /**
   * Detect which side made the most recent move using the host board's
   * last-move square highlights (Chess.com .highlight.square-XY / Lichess square.last-move).
   * Returns 'w' (White to move next), 'b' (Black to move next), or null if ambiguous.
   */
  function detectTurnFromLastMoveHighlight(board, site) {
    const highlightedCoords = [];

    if (site === 'chesscom') {
      const boardEl = document.querySelector(CHESSCOM_CONFIG.boardSelector);
      if (boardEl) {
        const highlights = queryAllDeep('.highlight', boardEl);
        for (const el of highlights) {
          const cls = typeof el.className === 'string' ? el.className : '';
          const m = cls.match(CHESSCOM_CONFIG.squareClassPattern);
          if (m) {
            const file = parseInt(m[1], 10) - 1;
            const rank = parseInt(m[2], 10) - 1;
            if (file >= 0 && file <= 7 && rank >= 0 && rank <= 7) {
              highlightedCoords.push([7 - rank, file]);
            }
          }
        }
      }
    } else if (site === 'lichess') {
      const boardEl = document.querySelector(LICHESS_CONFIG.boardSelector);
      if (boardEl) {
        const rect = boardEl.getBoundingClientRect();
        const sw = rect.width / 8;
        const sh = rect.height / 8;
        const wrap = boardEl.closest('.cg-wrap');
        const isFlipped = (wrap && wrap.classList.contains('orientation-black')) || LICHESS_CONFIG.isFlipped();
        const squares = boardEl.querySelectorAll('square.last-move');
        for (const sq of squares) {
          const tx = sq.style.transform || '';
          const m = tx.match(/translate(?:3d)?\(\s*(-?[\d.]+)(px|%)\s*,\s*(-?[\d.]+)(px|%)/);
          if (!m) continue;
          let col = m[2] === '%' ? Math.round(parseFloat(m[1]) / 12.5) : (sw > 0 ? Math.round(parseFloat(m[1]) / sw) : -1);
          let row = m[4] === '%' ? Math.round(parseFloat(m[3]) / 12.5) : (sh > 0 ? Math.round(parseFloat(m[3]) / sh) : -1);
          if (col < 0 || col > 7 || row < 0 || row > 7) continue;
          if (isFlipped) {
            col = 7 - col;
            row = 7 - row;
          }
          highlightedCoords.push([row, col]);
        }
      }
    }

    if (highlightedCoords.length === 0) return null;

    let sawWhite = false;
    let sawBlack = false;
    for (const [r, c] of highlightedCoords) {
      const p = board[r][c];
      if (!p) continue;
      if (isPieceColor(p, 'w')) sawWhite = true;
      else sawBlack = true;
    }

    // If a White piece sits on the last-move square (and no Black piece does),
    // White moved last → Black ('b') is to move next.
    if (sawWhite && !sawBlack) return 'b';
    if (sawBlack && !sawWhite) return 'w';
    return null;
  }

  /**
   * Detect which side moved between prevBoardGrid and current board.
   */
  function detectTurnFromBoardDiff(prevBoard, currBoard) {
    if (!prevBoard || !currBoard) return null;
    let whiteChanged = 0;
    let blackChanged = 0;
    let diffCount = 0;

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const before = prevBoard[r][c];
        const after = currBoard[r][c];
        if (before === after) continue;
        diffCount++;
        if (after && isPieceColor(after, 'w')) whiteChanged++;
        if (after && isPieceColor(after, 'b')) blackChanged++;
      }
    }

    if (diffCount === 0 || diffCount > 6) return null;
    if (whiteChanged > 0 && blackChanged === 0) return 'b';
    if (blackChanged > 0 && whiteChanged === 0) return 'w';
    return null;
  }

  /**
   * Authoritative side-to-move detection derived solely from actual chess
   * position, check legality, host move history, last-move highlights, and
   * board transition diff — never from playerColor or boardOrientation.
   *
   * @param {Array<Array<string|null>>} board
   * @returns {'w'|'b'} Active color
   */
  function detectActiveTurn(board) {
    try {
      const site = detectSite();

      // 1) Exact starting position is always White to move (handles resets & new games)
      if (board && boardPlacementString(board) === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR') {
        prevBoardGrid = cloneBoard(board);
        return 'w';
      }

      // 2) Check legality guard: a side whose king is NOT to move cannot be in check
      if (board) {
        const whiteInCheck = isKingInCheck(board, 'w');
        const blackInCheck = isKingInCheck(board, 'b');
        if (blackInCheck && !whiteInCheck) return 'b';
        if (whiteInCheck && !blackInCheck) return 'w';
      }

      // 3) Cross-check move history ply vs last-move highlight & board diff
      const ply = detectPlyFromMoveHistory(site);
      const plyTurn = ply !== null ? (ply % 2 === 0 ? 'w' : 'b') : null;
      const highlightTurn = board ? detectTurnFromLastMoveHighlight(board, site) : null;
      const diffTurn = board ? detectTurnFromBoardDiff(prevBoardGrid, board) : null;

      if (diffTurn) return diffTurn;
      if (highlightTurn) return highlightTurn;
      if (plyTurn) return plyTurn;
    } catch (_) {
      // Fall through to safe default
    }
    return 'w';
  }

  /**
   * Convert an 8x8 board array to a FEN position string.
   *
   * @param {Array<Array<string|null>>} board - 8x8 array, row 0 = rank 8
   * @returns {string} Complete FEN string
   */
  function boardToFEN(board) {
    const position = boardPlacementString(board);

    // Determine castling rights based on current piece positions
    let castling = '';
    if (board[7][4] === 'K') {
      if (board[7][7] === 'R') castling += 'K';
      if (board[7][0] === 'R') castling += 'Q';
    }
    if (board[0][4] === 'k') {
      if (board[0][7] === 'r') castling += 'k';
      if (board[0][0] === 'r') castling += 'q';
    }
    if (castling === '') castling = '-';

    const activeColor = detectActiveTurn(board);
    prevBoardGrid = cloneBoard(board);
    return `${position} ${activeColor} ${castling} - 0 1`;
  }

  // ===========================================================================
  // MAIN DISPATCHER — extractFEN()
  // ===========================================================================

  /**
   * Extract the current board position as a FEN string.
   * Dispatches to the correct site-specific adapter.
   *
   * @returns {string|null} FEN string or null if extraction failed
   */
  function extractFEN() {
    const site = detectSite();

    switch (site) {
      case 'chesscom':
        return extractFEN_ChessCom();
      case 'lichess':
        return extractFEN_Lichess();

      // ┌─────────────────────────────────────────────────────────────────────┐
      // │  ADD NEW SITE ADAPTERS HERE:                                       │
      // │  case 'chess24':                                                    │
      // │    return extractFEN_Chess24();                                      │
      // └─────────────────────────────────────────────────────────────────────┘

      default:
        console.warn('[Chess Assistant] Unsupported chess site:', window.location.hostname);
        return null;
    }
  }

  // ===========================================================================
  // PLAYER COLOR & VISUAL BOARD ORIENTATION (Strictly Decoupled)
  // ===========================================================================

  /**
   * Detect the host website's visual board flip state ('white' = unflipped, 'black' = flipped).
   * @returns {"white"|"black"}
   */
  function autoDetectBoardOrientation() {
    const site = detectSite();

    if (site === 'chesscom') {
      const boardEl = document.querySelector(CHESSCOM_CONFIG.boardSelector);
      if (boardEl) {
        const searchRoot = boardEl.shadowRoot || boardEl;
        if (
          CHESSCOM_CONFIG.isFlipped(boardEl) ||
          !!boardEl.closest('.flipped') ||
          (boardEl.shadowRoot && !!searchRoot.querySelector('.board.flipped'))
        ) {
          return 'black';
        }
        const coordText = searchRoot.querySelector('svg.coordinates text');
        if (coordText && coordText.textContent && coordText.textContent.trim() === '1') {
          return 'black';
        }
      }
    }

    if (site === 'lichess') {
      const boardEl = document.querySelector(LICHESS_CONFIG.boardSelector);
      const wrap = boardEl ? boardEl.closest('.cg-wrap, .orientation-black') : null;
      if ((wrap && wrap.classList.contains('orientation-black')) || LICHESS_CONFIG.isFlipped()) {
        return 'black';
      }
    }

    return 'white';
  }

  /**
   * Automatically detect the player's assigned color ('white' | 'black') from host DOM.
   * Separated from visual boardOrientation so manual flip never alters playerColor.
   * @returns {"white"|"black"}
   */
  function autoDetectPlayerColor() {
    const site = detectSite();
    if (site === 'chesscom') {
      // Check bottom player component color indicators if present on Chess.com
      const bottomPlayer = document.querySelector(
        '.board-layout-bottom .clock-component, .player-bottom .clock-component, .clock-bottom, .board-layout-bottom [data-color]'
      );
      if (bottomPlayer) {
        const dc = typeof bottomPlayer.getAttribute === 'function' ? bottomPlayer.getAttribute('data-color') : '';
        if ((bottomPlayer.classList && bottomPlayer.classList.contains('clock-black')) || dc === 'black') {
          return 'black';
        }
        if ((bottomPlayer.classList && bottomPlayer.classList.contains('clock-white')) || dc === 'white') {
          return 'white';
        }
      }
    }
    if (site === 'lichess') {
      // When logged into Lichess, match authenticated username (body[data-user] / #user_tag)
      // against explicit White/Black seat metadata (.game__meta__players .player.white / .black),
      // which remain orientation-independent even when flipping the board.
      try {
        const rawMe = (
          document.body?.getAttribute?.('data-user') ||
          document.body?.dataset?.user ||
          document.getElementById?.('user_tag')?.textContent ||
          ''
        ).trim().toLowerCase();
        if (rawMe) {
          const whiteLink = document.querySelector?.('.game__meta__players .player.white .user-link, .game__meta__players .player.white .text');
          const blackLink = document.querySelector?.('.game__meta__players .player.black .user-link, .game__meta__players .player.black .text');
          const matchesMe = (el) => {
            if (!el) return false;
            const href = el.getAttribute?.('href') || '';
            const m = href.match(/\/@\/([^/?#]+)/i);
            if (m && m[1].toLowerCase() === rawMe) return true;
            const toks = String(el.textContent || '').trim().split(/\s+/).filter(Boolean);
            return toks.length > 0 && toks[toks.length - 1].toLowerCase() === rawMe;
          };
          const inW = matchesMe(whiteLink);
          const inB = matchesMe(blackLink);
          if (inW && !inB) return 'white';
          if (inB && !inW) return 'black';
        }
      } catch (_) {
        // Fall through safely to board orientation fallback
      }
    }
    return autoDetectBoardOrientation();
  }

  /**
   * Resolve user's assigned player color ('white' | 'black').
   * Manual selection ('white' | 'black') overrides auto-detection.
   */
  function detectPlayerColor() {
    const mode = getSettings().playerColor || 'auto';
    if (mode === 'white' || mode === 'black') return mode;
    return autoDetectPlayerColor();
  }

  /**
   * Resolve visual mini-board & arrow orientation ('white' | 'black').
   * Completely independent of playerColor.
   */
  function resolveBoardOrientation() {
    const orient = getSettings().boardOrientation || 'auto';
    if (orient === 'white' || orient === 'black') return orient;
    return autoDetectBoardOrientation();
  }

  // ===========================================================================
  // MUTATION OBSERVER — Watch for board changes
  // ===========================================================================

  let debounceTimer = null;
  let lastFEN = null;
  let analysisDepth = 18; // Default analysis depth
  let pollingInterval = null;

  // engineElo: target Stockfish strength. 3600 = full strength (default). Lower
  // values make the engine recommend level-appropriate moves (e.g. set ~300 to
  // get moves a ~300-rated player would play) instead of perfect 3600 lines.
  let engineElo = 3600;

  // Watchdog: searches are time-bounded in the engine (≤~2s), so a result should
  // always arrive quickly. If the engine genuinely goes silent (no progress and
  // no result) for ANALYSIS_TIMEOUT_MS, nudge it — but only a few times, then give
  // up gracefully instead of looping forever (which would peg a low-end CPU).
  let analysisWatchdog = null;
  let watchdogRetries = 0;
  const MAX_WATCHDOG_RETRIES = 2;

  // Scale the watchdog timeout with depth so deeper searches aren't prematurely
  // interrupted. At depth ≤ 18 the engine has a 2s time budget → 7s watchdog.
  // Each depth level above 18 adds 1.5s of engine time → add the same to the
  // watchdog plus a comfortable buffer.
  function getWatchdogTimeout() {
    if (lastAnalyzeRequest && lastAnalyzeRequest.movetimeMs) {
      return Math.max(10000, lastAnalyzeRequest.movetimeMs + 6000);
    }
    const d = (lastAnalyzeRequest && lastAnalyzeRequest.depth) || analysisDepth || 18;
    if (d <= 18) return 7000;
    return 7000 + (d - 18) * 2000;
  }

  let lastAnalyzeRequest = null;

  function armWatchdog(fen, isRetry) {
    clearTimeout(analysisWatchdog);
    if (!isRetry) watchdogRetries = 0; // fresh search (or live progress) resets
    analysisWatchdog = setTimeout(() => {
      const ui = window.__chessAssistantUI;
      if (watchdogRetries >= MAX_WATCHDOG_RETRIES) {
        // Stop hammering the engine — show the last state and wait for the next move.
        if (ui) ui.setStatus('Engine busy — try a lower depth', false);
        console.warn('[Chess Assistant] Engine still silent — giving up retries');
        return;
      }
      watchdogRetries++;
      if (ui) ui.setStatus('Engine slow — retrying…', true);
      console.warn(`[Chess Assistant] Engine silent — retry ${watchdogRetries}/${MAX_WATCHDOG_RETRIES}`);
      const retryReq = lastAnalyzeRequest &&
        (lastAnalyzeRequest.fen === fen || fenPositionKey(lastAnalyzeRequest.fen) === fenPositionKey(fen))
        ? lastAnalyzeRequest
        : { depth: analysisDepth, elo: engineElo, movetimeMs: null };
      const stopMsg = chrome.runtime.sendMessage({ type: 'STOP_ENGINE', requestId: activeRequestId });
      if (stopMsg && typeof stopMsg.catch === 'function') stopMsg.catch(() => {});
      const retryMsg = chrome.runtime.sendMessage({
        type: 'ANALYZE_FEN',
        fen,
        depth: retryReq.depth,
        elo: retryReq.elo,
        multiPV: retryReq.multiPV,
        hashMB: retryReq.hashMB,
        movetimeMs: typeof retryReq.movetimeMs === 'number' ? retryReq.movetimeMs : null,
        completeFirst: Boolean(retryReq.completeFirst),
        expectedMultiPV: typeof retryReq.expectedMultiPV === 'number' ? retryReq.expectedMultiPV : null,
        rescueDepth: typeof retryReq.rescueDepth === 'number' ? retryReq.rescueDepth : null,
        rescueMovetimeMs: typeof retryReq.rescueMovetimeMs === 'number' ? retryReq.rescueMovetimeMs : null,
        requestId: activeRequestId,
      });
      if (retryMsg && typeof retryMsg.catch === 'function') retryMsg.catch(() => {});
      armWatchdog(fen, true); // keep watching, preserving the retry count
    }, getWatchdogTimeout());
  }

  let myMovesOnly = true;
  let lastLines = null;
  let lastRawLines = null;
  let lastAnalyzedFEN = null;
  let lastNeuralResult = null;
  let lastNeuralFen = null;
  let neuralAnalyzeToken = 0;
  let currentThreatReport = null;
  let currentSuggestions = null;
  let selectedSuggestionIdx = 0;
  let selectedThreatId = null;
  let currentQuizState = { revealed: false, guessResult: null, shuffledUcis: [] };
  let blindDrill = null;
  let blindLastResult = null;
  let blindStats = { total: 0, correct: 0, streak: 0 };
  let blindPeekTimer = null;
  let blindPeekUntil = 0;
  let puzzleCatalogIdx = 0;
  let puzzleSession = null;
  let puzzleSelectedSq = null;
  let puzzleCustomOpen = false;
  let puzzleCustomPendingReqId = null;
  let puzzlePendingCandidateMove = null;
  let evalCacheInstance = null;
  let neuralCacheInstance = null;
  let neuralHistoryInstance = null;
  let neuralPositionResults = new Map();
  let legacySnapshotCache = null; // read-only unattributed legacy snapshots from reopened v1 records
  let gameSource = 'live'; // 'live' | 'pgn' | 'fen'
  let gameStartFen = null;
  let gameHeaders = {};
  let gameMoves = [];
  let gameCursor = -1; // -1 = live tail, 0..gameMoves.length = explicit ply
  let gameExtractionStatus = 'start'; // 'start' | 'ok' | 'partial' | 'unavailable'
  let variationExplorer = null;
  let varSelectedSq = null;
  let analysisIoOpen = false;
  let reviewView = 'summary';
  let reviewSteps = [];
  let analysisDeepPending = false;
  let gameScanActive = false;
  let gameScanSource = 'stockfish';
  let gameScanQueue = [];
  let gameScanReqId = null;
  // Milestone 10: Move Reader & Game Library state
  let historyViewActive = false;
  let librarySearchQuery = '';
  let multiGameImports = null;
  let lastLiveEnded = false;
  let moveListObserver = null;
  let observedMoveListEl = null;
  // Milestone 9: AI Coach & Learning Assistant state
  let coachCacheInstance = null;
  let coachActionMode = 'auto'; // 'auto' | 'position' | 'move' | 'compare'
  let coachReviewTab = 'summary'; // 'summary' | 'moments' | 'plan'
  let coachCompareIdxA = 0;
  let coachCompareIdxB = 1;
  let coachExpanded = false;
  let coachQuestionState = null;
  let coachLastAnswer = null;
  let coachSelectedChoiceUci = null;
  let coachGenerationId = 0;
  let activeRequestId = 0;
  let engineState = 'initializing';
  let observedBoardEl = null;
  let boardObserver = null;
  let shadowBoardObserver = null;

  function updateEngineCenterState(state, detail = null) {
    engineState = state;
    const ui = window.__chessAssistantUI;
    if (!ui || !ui.shadowRoot) return;
    const stateLabel = ui.shadowRoot.getElementById('ca-engine-state-label');
    if (stateLabel) {
      const names = {
        initializing: 'Initializing…',
        ready: 'Ready',
        analyzing: 'Analyzing',
        paused: 'Paused (Manual)',
        stopped: 'Stopped',
        error: 'Error',
      };
      stateLabel.textContent = detail ? `${names[state] || state} · ${detail}` : (names[state] || state);
    }
  }

  function fenPositionKey(fen) {
    if (!fen) return '';
    const parts = fen.trim().split(/\s+/);
    return `${parts[0] || ''} ${parts[1] || 'w'}`;
  }

  let lastEffectiveColor = null;
  let lastEffectiveOrientation = null;

  function syncLiveGameHistory(liveFen, prevLiveFen = null) {
    const chess = chessApi();
    if (!liveFen || !chess) return;
    if (gameSource !== 'live') return;

    const site = detectSite();
    const completion = detectGameCompletion(liveFen);
    const hostSans = extractHostSANMoves(site);
    const hostInitialFen = extractHostInitialFEN(site);
    const mrApi = moveReaderApi();

    if (mrApi && typeof mrApi.reconstructGame === 'function') {
      const res = mrApi.reconstructGame({
        liveFen,
        prevLiveFen,
        hostSans,
        hostInitialFen,
        prevMoves: gameMoves,
        prevStartFen: gameStartFen,
        prevHeaders: gameHeaders,
        prevEnded: lastLiveEnded,
        completion,
        site,
        boardOrientation: resolveBoardOrientation(),
        doc: document,
      });
      if (res.resetReason) {
        reviewView = 'summary';
        variationExplorer = null;
        varSelectedSq = null;
        gameScanActive = false;
        gameScanQueue = [];
        analysisDeepPending = false;
        legacySnapshotCache = null;
        neuralPositionResults.clear();
        if (neuralHistoryInstance) neuralHistoryInstance.clear();
        resetCoachTransientState();
      }
      gameStartFen = res.startFen;
      gameHeaders = res.headers || {};
      gameMoves = Array.isArray(res.moves) ? res.moves : [];
      if (res.cursor === 0) {
        gameCursor = 0;
      } else if (typeof res.cursor === 'number' && res.cursor > 0 && res.cursor < gameMoves.length) {
        gameCursor = res.cursor;
      } else {
        gameCursor = -1;
      }
      gameExtractionStatus = res.extractionStatus || 'ok';
      lastLiveEnded = !!completion.ended;
      if (completion.ended && gameMoves.length >= 2 && getSettings().autoSaveCompletedGames !== false) {
        saveCurrentGameToLibrary({ silent: true });
      }
      return;
    }

    const hostHeaders = {
      Event: site === 'chesscom'
        ? (completion.ended ? 'Chess.com Completed Game' : 'Chess.com Live')
        : site === 'lichess'
          ? (completion.ended ? 'Lichess Completed Game' : 'Lichess Game')
          : 'Chessio Live',
    };
    if (completion.result && completion.result !== '*') {
      hostHeaders.Result = completion.result;
    }

    if (hostSans.length > 0) {
      const tokenText = hostSans.join(' ');
      let parsed = chess.parsePGN(tokenText);
      if ((!parsed || !parsed.moves || parsed.moves.length === 0)) {
        if (hostInitialFen && !chess.samePosition(hostInitialFen, chess.START_FEN, false)) {
          parsed = chess.parsePGN(`[SetUp "1"]\n[FEN "${hostInitialFen}"]\n\n${tokenText}`);
        }
      }
      if (parsed && parsed.moves && parsed.moves.length > 0) {
        if (chess.samePosition(parsed.finalFen, liveFen, false)) {
          gameStartFen = parsed.startFen;
          gameHeaders = { ...hostHeaders };
          gameMoves = parsed.moves;
          if (gameCursor > gameMoves.length) gameCursor = -1;
          gameExtractionStatus = parsed.ok ? 'ok' : 'partial';
          return;
        }
        const navIdx = parsed.moves.findIndex((m) => chess.samePosition(m.fenAfter, liveFen, false));
        if (navIdx >= 0) {
          gameStartFen = parsed.startFen;
          gameHeaders = { ...hostHeaders };
          gameMoves = parsed.moves;
          gameCursor = navIdx + 1;
          gameExtractionStatus = parsed.ok ? 'ok' : 'partial';
          return;
        }
        if (chess.samePosition(parsed.startFen, liveFen, false)) {
          gameStartFen = parsed.startFen;
          gameHeaders = { ...hostHeaders };
          gameMoves = parsed.moves;
          gameCursor = 0;
          gameExtractionStatus = parsed.ok ? 'ok' : 'partial';
          return;
        }
      }
    }

    if (chess.samePosition(liveFen, chess.START_FEN, false)) {
      gameStartFen = chess.START_FEN;
      gameHeaders = { ...hostHeaders };
      gameMoves = [];
      gameCursor = -1;
      gameExtractionStatus = 'start';
      return;
    }

    const anchorPrev = gameMoves.length > 0 ? gameMoves[gameMoves.length - 1].fenAfter : (prevLiveFen || gameStartFen);
    if (anchorPrev && !chess.samePosition(anchorPrev, liveFen, false)) {
      const legal = chess.generateLegalMoves(anchorPrev);
      let matchedMove = null;
      for (const m of legal) {
        const res = chess.makeMove(anchorPrev, m.uci);
        if (res && chess.samePosition(res.fen, liveFen, false)) {
          matchedMove = res;
          break;
        }
      }
      if (matchedMove) {
        const st = chess.parseFEN(anchorPrev);
        gameMoves.push({
          ply: gameMoves.length + 1,
          fullmove: st ? st.fullmove : 1,
          color: st && st.turn === 'b' ? 'black' : 'white',
          san: matchedMove.san,
          uci: matchedMove.uci,
          from: matchedMove.move.from,
          to: matchedMove.move.to,
          captured: matchedMove.move.captured || null,
          isCastle: matchedMove.move.isCastle || null,
          promo: matchedMove.move.promo || null,
          fenBefore: anchorPrev,
          fenAfter: matchedMove.fen,
        });
        gameHeaders = { ...hostHeaders };
        gameExtractionStatus = 'ok';
        return;
      }
    }

    if (gameMoves.length === 0) {
      gameStartFen = liveFen;
      gameHeaders = { ...hostHeaders };
      gameExtractionStatus = 'unavailable';
    } else if (completion.result && completion.result !== '*') {
      gameHeaders = { ...gameHeaders, ...hostHeaders };
    }
  }

  function isViewingDetachedAnalysis() {
    const settings = getSettings();
    if (!settings.advancedAnalysis) return false;
    if (gameSource !== 'live') return true;
    if (variationExplorer && !variationExplorer.isAtAnchor()) return true;
    if (gameCursor >= 0 && gameCursor < gameMoves.length) return true;
    return false;
  }

  function getActiveAnalysisFEN() {
    const settings = getSettings();
    if (settings.advancedAnalysis) {
      if (variationExplorer) return variationExplorer.currentFen();
      if (gameCursor === 0 && gameStartFen) return gameStartFen;
      if (gameCursor > 0 && gameMoves[gameCursor - 1]) return gameMoves[gameCursor - 1].fenAfter;
      if (gameSource !== 'live' && gameMoves.length > 0) return gameMoves[gameMoves.length - 1].fenAfter;
      if (gameSource !== 'live' && gameStartFen) return gameStartFen;
    }
    return lastFEN;
  }

  function processNewPosition(fen) {
    const curPlayerColor = detectPlayerColor();
    const curOrientation = resolveBoardOrientation();
    const posChanged = fenPositionKey(fen) !== fenPositionKey(lastFEN);
    const colorChanged = curPlayerColor !== lastEffectiveColor;
    const orientChanged = curOrientation !== lastEffectiveOrientation;

    if (!posChanged && !colorChanged && !orientChanged) return;

    const prevLiveFen = lastFEN;
    lastFEN = fen;
    lastEffectiveColor = curPlayerColor;
    lastEffectiveOrientation = curOrientation;

    if (colorChanged && window.__chessAssistantUI && window.__chessAssistantUI.shadowRoot) {
      syncSettingsDrawerUI(window.__chessAssistantUI.shadowRoot, getSettings());
    }

    if (posChanged) {
      if (!isViewingDetachedAnalysis()) {
        resetCoachTransientState();
      }
      syncLiveGameHistory(fen, prevLiveFen);
      console.log('[Chessio] New position detected:', fen);
      if (getSettings().puzzleMode && puzzleSession) {
        return; // Keep active puzzle board undisturbed while recording latest live FEN
      }
      if (isViewingDetachedAnalysis()) {
        if (window.__chessAssistantUI && window.__chessAssistantUI.shadowRoot) {
          refreshAnalysisPanel(window.__chessAssistantUI.shadowRoot);
        }
        return; // Preserve user's historical move or variation branch
      }
      lastLines = null;
      lastRawLines = null;
      lastAnalyzedFEN = null;
      lastNeuralResult = null;
      lastNeuralFen = null;
      currentThreatReport = null;
      currentSuggestions = null;
      selectedSuggestionIdx = 0;
      selectedThreatId = null;
      varSelectedSq = null;
      currentQuizState = { revealed: false, guessResult: null, shuffledUcis: [] };
      analyzeCurrentPosition(false);
    } else if (colorChanged) {
      console.log('[Chessio] Auto player color updated:', curPlayerColor);
      if (getSettings().puzzleMode && puzzleSession) return;
      analyzeCurrentPosition(false);
    } else if (orientChanged && window.__chessAssistantUI) {
      if (getSettings().puzzleMode && puzzleSession) return;
      const shownFen = getActiveAnalysisFEN() || fen;
      window.__chessAssistantUI.updateBoard(shownFen, curOrientation);
      const orientLines = getArrowsLinesForView();
      if (orientLines) {
        window.__chessAssistantUI.updateArrows(orientLines, curOrientation);
      }
    }
  }

  function activeEngineStyle(settings) {
    return normalizeEngineMode(settings.engineMode) === 'engine' &&
      !settings.puzzleMode && !settings.suggestionMode &&
      settings.engineStyle && settings.engineStyle !== 'balanced' ? settings.engineStyle : null;
  }

  function analyzeCurrentPosition(forceRun = false, opts = {}) {
    if (localPlay && opts.localSession !== localPlay) endLocalPlay();
    const fen = getActiveAnalysisFEN();
    if (!fen || !window.__chessAssistantUI) return;

    const ui = window.__chessAssistantUI;
    const settings = getSettings();
    if (settings.puzzleMode && puzzleSession && !forceRun) {
      return;
    }
    const isDetached = isViewingDetachedAnalysis();
    const completion = (!isDetached && gameSource === 'live') ? detectGameCompletion(fen) : { ended: false };
    const isReviewContext = isDetached || settings.advancedAnalysis || gameSource !== 'live' || !!completion.ended;
    const playerColor = detectPlayerColor();
    const boardOrientation = resolveBoardOrientation();
    const curMode = opts.deep ? 'engine' : normalizeEngineMode(settings.engineMode);
    if (curMode === 'neural' && neuralApi()) {
      analyzeNeuralPosition(fen, settings, {
        forceRun,
        forceFresh: opts.forceFresh,
        isReviewContext,
        playerColor,
        boardOrientation,
        fromScan: !!opts.fromScan,
      });
      return;
    }
    const isHumanMode = !opts.deep && curMode === 'human' && !!humanApi();
    const hApi = humanApi();
    const humanElo = isHumanMode ? hApi.normalizeElo(settings.humanElo) : 1200;
    const eloProfile = isHumanMode && typeof hApi.describeEloProfile === 'function'
      ? hApi.describeEloProfile(humanElo)
      : null;
    const recSearch = isHumanMode && typeof hApi.getRecommendedSearchConfig === 'function'
      ? hApi.getRecommendedSearchConfig(humanElo, { latencyProfile: 'fast_complete' })
      : null;
    const styleProfile = isHumanMode ? hApi.getStyleProfile(settings.humanStyle) : null;
    const chess = chessApi();
    const parsedForCount = chess ? chess.parseFEN(fen) : null;
    const legalMovesCount = parsedForCount ? chess.generateLegalMoves(parsedForCount).length : 5;
    const expectedMultiPV = isHumanMode ? Math.min(5, Math.max(1, legalMovesCount)) : null;
    const baseMultiPV = settings.multiPV || 3;
    const useEngineStyle = !opts.deep && activeEngineStyle(settings);
    const multiPV = isHumanMode || useEngineStyle
      ? Math.max(5, baseMultiPV)
      : ((settings.suggestionMode || opts.deep) ? Math.max(3, baseMultiPV) : baseMultiPV);
    const hashMB = settings.hashMB || 16;
    const autoAnalysis = settings.autoAnalysis !== false;
    const deepDepth = Math.max(settings.analysisDeepDepth || 22, analysisDepth);
    const humanDepthCap = recSearch ? recSearch.depthCap : (eloProfile ? eloProfile.depthCap : 14);
    const effectiveDepth = opts.deep
      ? deepDepth
      : (isHumanMode ? Math.min(analysisDepth, humanDepthCap) : analysisDepth);
    const effectiveElo = (isHumanMode || opts.deep) ? 3600 : engineElo;
    const movetimeMs = opts.deep
      ? Math.min(18000, 4000 + Math.max(0, deepDepth - 18) * 2000)
      : (isHumanMode && recSearch ? recSearch.movetimeMs : null);
    const completeFirst = Boolean(isHumanMode && (!recSearch || recSearch.completeFirst !== false));
    const rescueDepth = isHumanMode && recSearch ? recSearch.rescueDepth : null;
    const rescueMovetimeMs = isHumanMode && recSearch ? recSearch.rescueMovetimeMs : null;
    const eloLabel = effectiveElo >= 3600 ? 'Max' : String(effectiveElo);
    const modeLabel = isHumanMode ? `Human (Lichess ~${humanElo} · ${styleProfile.label})` : `${eloLabel}`;

    const bestLabelEl = ui.shadowRoot ? ui.shadowRoot.getElementById('ca-best-label') : null;
    if (bestLabelEl) {
      bestLabelEl.textContent = getSettings().puzzleMode ? 'Puzzle' : (isHumanMode ? 'Human Move' : 'Best Move');
    }

    lastEffectiveColor = playerColor;
    lastEffectiveOrientation = boardOrientation;

    ui.updateBoard(fen, boardOrientation);
    refreshThreatDetection(ui.shadowRoot, fen);
    refreshSuggestionView(ui.shadowRoot, fen);
    refreshAnalysisPanel(ui.shadowRoot);
    refreshCoachPanel(ui.shadowRoot);

    const sideToMove = fen.split(' ')[1] === 'b' ? 'black' : 'white';
    const isMyTurn = sideToMove === playerColor;

    // Cancel any active whole-game background scan if user triggers manual/board analysis
    if (!opts.fromScan && gameScanActive) {
      gameScanActive = false;
      gameScanQueue = [];
      gameScanReqId = null;
      refreshAnalysisPanel(ui.shadowRoot);
    }

    activeRequestId++;

    if (!isReviewContext && myMovesOnly && !isMyTurn && !forceRun && !opts.deep) {
      clearTimeout(analysisWatchdog);
      analysisDeepPending = false;
      lastLines = null;
      lastRawLines = null;
      currentSuggestions = null;
      lastAnalyzeRequest = null;
      chrome.runtime.sendMessage({ type: 'STOP_ENGINE', requestId: activeRequestId }).catch(() => {});
      ui.updateArrows([], boardOrientation);
      ui.updatePVLines([], fen);
      refreshSuggestionView(ui.shadowRoot, fen);
      refreshCoachPanel(ui.shadowRoot);
      ui.setStatus(
        `Waiting (${sideToMove === 'white' ? 'White' : 'Black'} turn · You: ${playerColor === 'white' ? 'White' : 'Black'}) · ${isHumanMode ? modeLabel : `MPV ${multiPV}`}`,
        'idle'
      );
      updateEngineCenterState('ready', 'Opponent turn');
      showPVMessage(ui.shadowRoot, 'Opponent to move…');
      setBestMoveSummary(ui.shadowRoot, { evalText: '—', moveText: 'Opponent turn', depthText: 'WAIT', tone: 'neutral' });
      return;
    }

    if (!autoAnalysis && !forceRun && !opts.deep) {
      clearTimeout(analysisWatchdog);
      analysisDeepPending = false;
      lastLines = null;
      lastRawLines = null;
      currentSuggestions = null;
      lastAnalyzeRequest = null;
      chrome.runtime.sendMessage({ type: 'STOP_ENGINE', requestId: activeRequestId }).catch(() => {});
      ui.updateArrows([], boardOrientation);
      ui.updatePVLines([], fen);
      refreshSuggestionView(ui.shadowRoot, fen);
      refreshCoachPanel(ui.shadowRoot);
      ui.setStatus(`Paused (Manual) · ${isHumanMode ? modeLabel : `MPV ${multiPV} · ${eloLabel}`}`, 'paused');
      updateEngineCenterState('paused');
      showPVMessage(ui.shadowRoot, 'Manual mode — click Analyze (▶)');
      setBestMoveSummary(ui.shadowRoot, { evalText: '—', moveText: 'Paused', depthText: `D${effectiveDepth}`, tone: 'neutral' });
      return;
    }

    // Authoritative terminal checkmate/stalemate handling (instant & accurate even before Stockfish)
    const terminalScore = analysisApi() && typeof analysisApi().resolveTerminalScore === 'function'
      ? analysisApi().resolveTerminalScore(fen)
      : null;
    if (terminalScore) {
      clearTimeout(analysisWatchdog);
      analysisDeepPending = false;
      lastAnalyzeRequest = null;
      chrome.runtime.sendMessage({ type: 'STOP_ENGINE', requestId: activeRequestId }).catch(() => {});
      handleEngineAnalysisPayload({
        bestMove: '(none)',
        fen,
        lines: [{ rank: 1, depth: 0, score: terminalScore, pv: [] }],
        terminal: true,
      }, settings, false);
      return;
    }

    // Check position eval cache first to avoid duplicate Stockfish searches
    const cache = getEvalCache();
    if (cache && !opts.deep && !opts.forceFresh) {
      const hit = cache.lookupBestAvailable(fen, { elo: effectiveElo, multiPV, minDepth: effectiveDepth });
      const hitCompleteForHuman = !isHumanMode || (
        hit &&
        hit.result &&
        Array.isArray(hit.result.lines) &&
        hit.result.lines.length >= expectedMultiPV &&
        hit.result.isCompleteMultiPV !== false
      );
      if (hit && hit.result && hitCompleteForHuman) {
        clearTimeout(analysisWatchdog);
        analysisDeepPending = false;
        lastAnalyzeRequest = null;
        chrome.runtime.sendMessage({ type: 'STOP_ENGINE', requestId: activeRequestId }).catch(() => {});
        handleEngineAnalysisPayload({ ...hit.result, fen }, settings, true);
        return;
      }
    }

    lastLines = null;
    analysisDeepPending = !!opts.deep;
    ui.updateArrows([], boardOrientation);
    ui.setStatus(
      opts.deep
        ? `Deep analyzing D${effectiveDepth} · MPV ${multiPV}…`
        : isHumanMode
          ? `Human thinking · Lichess ~${humanElo} · ${styleProfile.label}`
          : `Analyzing D${effectiveDepth} · MPV ${multiPV} · ${eloLabel}`,
      'active'
    );
    updateEngineCenterState('analyzing', opts.deep ? `Deep D${effectiveDepth}` : (isHumanMode ? `Human · D${effectiveDepth}` : `D${effectiveDepth}`));
    showPVMessage(ui.shadowRoot, opts.deep ? `Deep evaluating to D${effectiveDepth}…` : (isHumanMode ? 'Evaluating human candidates…' : 'Analyzing position...'));
    setBestMoveSummary(ui.shadowRoot, {
      evalText: '…',
      moveText: opts.deep ? `Deep D${effectiveDepth}…` : (isHumanMode ? 'Thinking…' : 'Calculating'),
      depthText: `D${effectiveDepth}`,
      tone: 'neutral',
    });

    const reqId = activeRequestId;
    lastAnalyzeRequest = {
      fen,
      depth: effectiveDepth,
      elo: effectiveElo,
      multiPV,
      hashMB,
      movetimeMs,
      completeFirst,
      expectedMultiPV,
      rescueDepth,
      rescueMovetimeMs,
      deep: !!opts.deep,
    };
    chrome.runtime.sendMessage({
      type: 'ANALYZE_FEN',
      fen: fen,
      depth: effectiveDepth,
      elo: effectiveElo,
      multiPV,
      hashMB,
      movetimeMs,
      completeFirst,
      expectedMultiPV,
      rescueDepth,
      rescueMovetimeMs,
      requestId: reqId,
    });
    armWatchdog(fen);
  }

  function stopCurrentAnalysis() {
    endLocalPlay();
    clearTimeout(analysisWatchdog);
    analysisDeepPending = false;
    gameScanActive = false;
    gameScanQueue = [];
    gameScanReqId = null;
    activeRequestId++;
    neuralAnalyzeToken++;
    const curMode = normalizeEngineMode(getSettings().engineMode);
    if (curMode === 'neural' && neuralApi()) {
      neuralApi().stop();
    } else {
      chrome.runtime.sendMessage({ type: 'STOP_ENGINE', requestId: activeRequestId }).catch(() => {});
    }
    const ui = window.__chessAssistantUI;
    if (ui) {
      ui.setStatus('Stopped by user', 'idle');
      updateEngineCenterState('stopped', curMode === 'neural' ? 'Neural' : null);
      if (ui.shadowRoot) {
        renderNeuralPanel(ui.shadowRoot, lastNeuralResult);
        refreshAnalysisPanel(ui.shadowRoot);
      }
    }
  }

  /**
   * Called whenever the board DOM changes.
   * Debounces rapid changes (e.g., piece animations) and triggers analysis.
   */
  function onBoardChange() {
    clearTimeout(debounceTimer);

    debounceTimer = setTimeout(() => {
      const fen = extractFEN();
      if (!fen) return;
      processNewPosition(fen);
    }, 300); // 300ms debounce to avoid spamming during animations
  }

  /**
   * Polling fallback: periodically re-extract the board position.
   * This catches opponent moves that the MutationObserver might miss
   * (e.g., if Chess.com updates pieces via JavaScript without DOM mutations,
   * or if mutations happen in a shadow root we can't observe).
   */
  function startPolling() {
    if (pollingInterval) return;

    pollingInterval = setInterval(() => {
      if (observedBoardEl && !observedBoardEl.isConnected) {
        console.log('[Chessio] Board replaced in SPA navigation; re-attaching observer...');
        if (boardObserver) { boardObserver.disconnect(); boardObserver = null; }
        if (shadowBoardObserver) { shadowBoardObserver.disconnect(); shadowBoardObserver = null; }
        if (moveListObserver) { moveListObserver.disconnect(); moveListObserver = null; }
        observedBoardEl = null;
        observedMoveListEl = null;
        lastFEN = null;
        prevBoardGrid = null;
        lastLines = null;
        activeRequestId++;
        startObserver();
        return;
      }

      const fen = extractFEN();
      if (!fen) return;
      processNewPosition(fen);
    }, 1500);

    console.log('[Chessio] Polling fallback started (1.5s interval).');
  }

  function startObserver() {
    const site = detectSite();
    if (!site) return;

    const boardSelector =
      site === 'chesscom' ? CHESSCOM_CONFIG.boardSelector : LICHESS_CONFIG.boardSelector;

    const boardEl = document.querySelector(boardSelector);
    if (!boardEl) {
      setTimeout(startObserver, 2000);
      return;
    }

    if (observedBoardEl === boardEl && boardObserver) return;
    if (boardObserver) boardObserver.disconnect();
    if (shadowBoardObserver) shadowBoardObserver.disconnect();
    observedBoardEl = boardEl;

    console.log(`[Chessio] Board found on ${site}. Starting observer.`);

    const observerCallback = (mutations) => {
      const hasRelevantChange = mutations.some(
        (m) =>
          m.type === 'childList' ||
          (m.type === 'attributes' &&
            (m.attributeName === 'class' ||
              m.attributeName === 'style' ||
              m.attributeName === 'transform' ||
              m.attributeName === 'flipped' ||
              m.attributeName === 'data-flipped'))
      );
      if (hasRelevantChange) onBoardChange();
    };

    const observerConfig = {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'transform', 'flipped', 'data-flipped'],
    };

    boardObserver = new MutationObserver(observerCallback);
    boardObserver.observe(boardEl, observerConfig);

    if (site === 'chesscom' && boardEl.shadowRoot) {
      shadowBoardObserver = new MutationObserver(observerCallback);
      shadowBoardObserver.observe(boardEl.shadowRoot, observerConfig);
    }

    const moveListEl = queryAllDeep(MOVE_LIST_ROOTS)[0] || null;
    if (moveListEl && moveListEl !== observedMoveListEl) {
      if (moveListObserver) moveListObserver.disconnect();
      observedMoveListEl = moveListEl;
      moveListObserver = new MutationObserver(() => onBoardChange());
      moveListObserver.observe(moveListEl, { childList: true, subtree: true, characterData: true });
    }

    onBoardChange();
    startPolling();
  }

  // ===========================================================================
  // UI INJECTION — Shadow DOM
  // ===========================================================================

  /**
   * Inject the Chess Assistant UI into the page using Shadow DOM.
   * Shadow DOM prevents the host page's CSS from breaking our layout.
   */
  // ===========================================================================
  // MILESTONE 2 HELPERS — Settings, Sound, Shortcuts, Viewport Clamping
  // ===========================================================================

  const ns = window.__chessio || {};
  const storageApi = ns.storage || null;
  const soundApi = ns.sound || { playCue: () => {}, showToast: () => {} };
  const shortcutsApi = ns.shortcuts || null;

  function humanApi() {
    return (window.__chessio && window.__chessio.human) || null;
  }

  function neuralApi() {
    return (window.__chessio && window.__chessio.neural) || null;
  }

  function normalizeEngineMode(mode) {
    return (mode === 'human' || mode === 'neural') ? mode : 'engine';
  }

  function threatsApi() {
    return (window.__chessio && window.__chessio.threats) || null;
  }

  function suggestionsApi() {
    return (window.__chessio && window.__chessio.suggestions) || null;
  }

  function blindApi() {
    return (window.__chessio && window.__chessio.blind) || null;
  }

  function puzzlesApi() {
    return (window.__chessio && window.__chessio.puzzles) || null;
  }

  function analysisApi() {
    return (window.__chessio && window.__chessio.analysis) || null;
  }

  function coachApi() {
    return (window.__chessio && window.__chessio.coach) || null;
  }

  function moveReaderApi() {
    return (window.__chessio && window.__chessio.moveReader) || null;
  }

  function libraryApi() {
    return (window.__chessio && window.__chessio.library) || null;
  }

  function getEvalCache() {
    if (!evalCacheInstance && analysisApi()) {
      // A full review needs both endpoints of every ply, plus live/deep variants.
      evalCacheInstance = analysisApi().createEvalCache(1024);
    }
    return evalCacheInstance;
  }

  function getNeuralCache() {
    if (!neuralCacheInstance && analysisApi() && typeof analysisApi().createNeuralEvalCache === 'function') {
      neuralCacheInstance = analysisApi().createNeuralEvalCache({ maxEntries: 128, ttlMs: 30 * 60 * 1000 });
    }
    return neuralCacheInstance;
  }

  function getNeuralHistory() {
    if (!neuralHistoryInstance && analysisApi() && typeof analysisApi().createNeuralHistory === 'function') {
      neuralHistoryInstance = analysisApi().createNeuralHistory(200);
    }
    return neuralHistoryInstance;
  }

  function getActiveNeuralFilter(settings = getSettings()) {
    const nApi = neuralApi();
    const modelKey = (nApi && typeof nApi.normalizeModelKey === 'function'
      ? nApi.normalizeModelKey(settings?.neuralModelVersion)
      : (settings?.neuralModelVersion === 'v1' ? 'v1' : 'v2c')) || 'v2c';
    const spec = nApi && typeof nApi.getModelSpec === 'function' ? nApi.getModelSpec(modelKey) : null;
    const meta = nApi ? nApi.getModelMetadata() : null;
    const metaMatches = meta && meta.modelKey === modelKey;
    const d = spec?.defaults || {};
    if (modelKey === 'v2c') {
      return {
        modelKey: 'v2c',
        engineSource: 'chessio-neural-v2c',
        modelHash: (metaMatches && meta.modelHash) || spec?.modelHash || 'de7511145bad0deb1e3e9d09e64265739b7073e46fdab6a456b22bf38b7aed2a',
        modelVersion: (metaMatches && meta.modelVersion) || spec?.modelVersion || 'CHN2-v2-L384-H64x64-G26-P48-i8',
        searchDepth: d.maxDepth || 12,
        maxTimeMs: settings.neuralTimeMs || 500,
        quiescenceDepth: d.quiescenceDepth ?? 2,
        multiPV: settings?.multiPV || 3,
        nodeLimit: d.nodeLimit || 250000,
        policyOrdering: false,
        exactRootRanking: true,
        useAlphaBeta: true,
      };
    }
    return {
      modelKey: 'v1',
      engineSource: 'chessio-neural-v1',
      modelHash: (metaMatches && meta.modelHash) || spec?.modelHash || (nApi && nApi.APPROVED_MODEL_HASH) || '81c051674b444388db089171e69f8493bca0e793f8758e9c701fd65e6ef9c8f9',
      modelVersion: (metaMatches && meta.modelVersion) || spec?.modelVersion || (nApi && nApi.APPROVED_MODEL_VERSION) || 'CHNN-v1-L256-H32x32-i8',
      searchDepth: 1,
      maxTimeMs: 0,
      quiescenceDepth: 2,
      multiPV: settings?.multiPV || 3,
      nodeLimit: 25000,
      policyOrdering: false,
      exactRootRanking: true,
      useAlphaBeta: true,
    };
  }

  function lookupActiveNeuralForFen(fen, settings = getSettings()) {
    if (!fen) return null;
    const f = getActiveNeuralFilter(settings);
    if (
      lastNeuralResult &&
      lastNeuralFen &&
      fenPositionKey(lastNeuralFen) === fenPositionKey(fen) &&
      (!lastNeuralResult.modelHash || lastNeuralResult.modelHash === f.modelHash)
    ) {
      return lastNeuralResult;
    }
    const nCache = getNeuralCache();
    if (!nCache) return null;
    const hit = nCache.getByFenAny(fen, { modelHash: f.modelHash, engineSource: f.engineSource });
    return hit && hit.result ? hit.result : null;
  }

  function getCoachCache() {
    if (!coachCacheInstance && coachApi()) {
      coachCacheInstance = coachApi().createExplanationCache(96);
    }
    return coachCacheInstance;
  }

  function resetCoachTransientState() {
    coachGenerationId++;
    coachQuestionState = null;
    coachLastAnswer = null;
    coachSelectedChoiceUci = null;
    coachCompareIdxA = 0;
    coachCompareIdxB = 1;
  }

  // Mode belongs to this page. Opening a new tab must not switch an existing one.
  let pageEngineMode = 'engine';
  function getSettings() {
    return storageApi ? { ...storageApi.get(), engineMode: pageEngineMode } : {
      layoutMode: 'full',
      dock: 'top-right',
      position: { x: null, y: null },
      width: 336,
      height: null,
      panelDensity: 'comfortable',
      minimized: false,
      visible: true,
      pinned: false,
      theme: 'smoked-obsidian',
      accentColor: 'emerald',
      opacity: 0.86,
      blur: 20,
      boardTheme: 'auto',
      boardShowCoords: true,
      showArrows: true,
      arrowStyle: 'classic',
      arrowOpacity: 0.94,
      elo: 3600,
      depth: 18,
      multiPV: 3,
      hashMB: 16,
      autoAnalysis: true,
      myMovesOnly: true,
      engineMode: pageEngineMode,
      humanElo: 1200,
      humanStyle: 'balanced',
      engineStyle: 'balanced',
      humanBlunderGuard: true,
      suggestionMode: false,
      showExplanations: true,
      suggestionQuizMode: false,
      threatDetection: false,
      threatOverlays: { checksAndMates: true, hanging: true, tactics: true, attacked: true },
      blindMode: false,
      blindPreset: 'hide_all',
      blindHideCoords: false,
      blindHideArrows: false,
      puzzleMode: false,
      puzzleDifficulty: 'all',
      puzzleTheme: 'all',
      advancedAnalysis: false,
      analysisDeepDepth: 22,
      analysisShowGraph: true,
      analysisShowInsights: true,
      analysisGraphSource: 'active',
      aiCoachEnabled: true,
      learningLevel: 'intermediate',
      coachModeEnabled: false,
      explanationDetail: 'concise',
      llmProviderEnabled: false,
      externalAnalysisConsent: false,
      autoSaveCompletedGames: true,
      librarySortOrder: 'newest',
      puzzleStats: { solved: 0, failed: 0, streak: 0, bestStreak: 0, solvedIds: [], recent: [] },
      playerColor: 'auto',
      boardOrientation: 'auto',
      soundEnabled: false,
      soundVolume: 0.35,
      soundScope: 'all',
      notificationsEnabled: true,
      shortcuts: {
        togglePanel: 'Ctrl+Shift+A',
        toggleCompact: 'Alt+C',
        flipBoard: 'Alt+F',
        minimizePanel: 'Alt+M',
        pinPanel: 'Alt+P',
        analyzeNow: 'Alt+A',
        stopAnalysis: 'Alt+S',
        toggleSuggest: 'Alt+Q',
        toggleThreats: 'Alt+T',
        toggleAnalysis: 'Alt+G',
      },
    };
  }

  function updateSettings(partial, immediate = false) {
    const { engineMode, ...persistent } = partial;
    if (engineMode !== undefined) pageEngineMode = normalizeEngineMode(engineMode);
    if (storageApi && Object.keys(persistent).length) {
      return { ...storageApi.update(persistent, immediate), engineMode: pageEngineMode };
    }
    return getSettings();
  }

  function applyResponsiveBands(container, widthPx, heightPx) {
    if (!container || !container.dataset) return;
    const vw = (typeof window !== 'undefined' && window.innerWidth) || 1280;
    const vh = (typeof window !== 'undefined' && window.innerHeight) || 800;
    const effW = widthPx || 336;
    const effH = heightPx || null;
    container.dataset.widthBand = effW <= 305 ? 'narrow' : (effW >= 450 ? 'wide' : 'normal');
    container.dataset.heightBand = ((effH && effH <= 400) || vh <= 520)
      ? 'short'
      : ((effH && effH >= 600) ? 'tall' : 'normal');
    container.dataset.hasHeight = effH ? 'true' : 'false';
    void vw;
  }

  function clampHostToViewport(host, container) {
    if (!host) return;
    const margin = 8;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const maxW = Math.max(280, vw - margin * 2);
    const maxH = Math.max(260, vh - margin * 2);
    const settings = getSettings();

    if (container && container.style) {
      const compW = typeof getComputedStyle === 'function'
        ? parseInt(getComputedStyle(container).getPropertyValue('--ca-panel-width'), 10)
        : 0;
      const rawW = compW || settings.width || 336;
      const clampedW = Math.min(rawW, maxW);
      if (rawW > maxW) {
        container.style.setProperty('--ca-panel-width', `${clampedW}px`);
      }

      const compH = typeof getComputedStyle === 'function'
        ? parseInt(getComputedStyle(container).getPropertyValue('--ca-panel-height'), 10)
        : 0;
      const rawH = (!Number.isNaN(compH) && compH > 0) ? compH : settings.height;
      let clampedH = null;
      if (typeof rawH === 'number' && !Number.isNaN(rawH)) {
        clampedH = Math.min(rawH, maxH);
        if (rawH > maxH && !settings.minimized) {
          container.style.setProperty('--ca-panel-height', `${clampedH}px`);
        }
      }
      applyResponsiveBands(container, clampedW, clampedH);
    }

    const rect = host.getBoundingClientRect ? host.getBoundingClientRect() : { width: 0, height: 0 };
    if (rect.width === 0 || rect.height === 0) return;

    if (settings.dock !== 'free') return;

    let left = rect.left;
    let top = rect.top;
    const maxLeft = Math.max(margin, vw - rect.width - margin);
    const maxTop = Math.max(margin, vh - rect.height - margin);
    left = Math.min(maxLeft, Math.max(margin, left));
    top = Math.min(maxTop, Math.max(margin, top));

    host.style.left = `${Math.round(left)}px`;
    host.style.top = `${Math.round(top)}px`;
    host.style.right = 'auto';
    host.style.bottom = 'auto';
  }

  function applyPanelPosition(host, container, settings) {
    if (!host) return;
    const pad = '16px';
    host.style.left = 'auto';
    host.style.right = 'auto';
    host.style.top = 'auto';
    host.style.bottom = 'auto';

    switch (settings.dock) {
      case 'top-left':
        host.style.top = pad;
        host.style.left = pad;
        break;
      case 'bottom-left':
        host.style.bottom = pad;
        host.style.left = pad;
        break;
      case 'bottom-right':
        host.style.bottom = pad;
        host.style.right = pad;
        break;
      case 'free':
        if (settings.position && settings.position.x != null && settings.position.y != null) {
          host.style.left = `${settings.position.x}px`;
          host.style.top = `${settings.position.y}px`;
          clampHostToViewport(host, container);
          break;
        }
        // fall through to top-right if coordinates missing
      case 'top-right':
      default:
        host.style.top = pad;
        host.style.right = pad;
        break;
    }
  }

  function applyVisualSettings(shadowRoot, host, container, settings) {
    if (!shadowRoot || !container) return;

    container.dataset.theme = settings.theme || 'smoked-obsidian';
    container.dataset.accent = settings.accentColor || 'emerald';
    container.dataset.boardTheme = settings.boardTheme || 'auto';
    container.dataset.density = settings.panelDensity || 'comfortable';
    container.style.setProperty('--ca-opacity', String(settings.opacity));
    container.style.setProperty('--ca-blur', `${settings.blur}px`);
    if (host) {
      host.style.setProperty('--ca-opacity', String(settings.opacity));
      host.style.setProperty('--ca-blur', `${settings.blur}px`);
    }
    container.classList.toggle('ca-no-blur', !settings.blur || settings.blur <= 0);
    if (!settings.notificationsEnabled && soundApi.hideToast) {
      soundApi.hideToast(shadowRoot);
    }

    const maxW = Math.max(280, window.innerWidth - 16);
    const maxH = Math.max(260, window.innerHeight - 16);
    const safeWidth = Math.min(settings.width || 336, maxW);
    const safeHeight = (!settings.minimized && typeof settings.height === 'number' && !Number.isNaN(settings.height))
      ? Math.max(260, Math.min(settings.height, maxH))
      : null;

    container.style.setProperty('--ca-panel-width', `${safeWidth}px`);
    container.style.setProperty('--ca-panel-height', safeHeight ? `${safeHeight}px` : 'auto');
    applyResponsiveBands(container, safeWidth, safeHeight);

    const isHistoryWs = !!historyViewActive && !settings.puzzleMode;
    const isAnalysisWs = !!settings.advancedAnalysis && !settings.puzzleMode && !isHistoryWs;
    container.classList.toggle('ca-workspace-history', isHistoryWs);
    container.classList.toggle('ca-workspace-analysis', isAnalysisWs);
    const histPanel = shadowRoot.getElementById('ca-history-panel');
    if (histPanel && !isHistoryWs) histPanel.classList.add('ca-hidden');
    container.classList.toggle('ca-compact', settings.layoutMode === 'compact');
    container.classList.toggle('ca-pinned', !!settings.pinned);
    container.classList.toggle('ca-minimized', !!settings.minimized);

    const wsLiveBtn = shadowRoot.getElementById('ca-ws-live-btn');
    const wsAnBtn = shadowRoot.getElementById('ca-ws-analysis-btn');
    const wsHistBtn = shadowRoot.getElementById('ca-ws-history-btn');
    if (wsLiveBtn) wsLiveBtn.classList.toggle('ca-active', !isAnalysisWs && !isHistoryWs);
    if (wsAnBtn) wsAnBtn.classList.toggle('ca-active', isAnalysisWs);
    if (wsHistBtn) wsHistBtn.classList.toggle('ca-active', isHistoryWs);

    const wsBar = shadowRoot.getElementById('ca-workspace-bar');
    const mainScroll = shadowRoot.getElementById('ca-main-scroll');
    const toolbar = shadowRoot.getElementById('ca-toolbar');
    const body = shadowRoot.getElementById('ca-body');
    const footer = shadowRoot.getElementById('ca-footer');
    const statusEl = shadowRoot.getElementById('ca-status');
    const drawer = shadowRoot.getElementById('ca-settings-drawer');
    if (wsBar) wsBar.style.display = settings.minimized ? 'none' : '';
    if (mainScroll) mainScroll.style.display = settings.minimized ? 'none' : '';
    if (toolbar) toolbar.style.display = settings.minimized ? 'none' : '';
    if (body) body.style.display = settings.minimized ? 'none' : '';
    if (footer) footer.style.display = settings.minimized ? 'none' : '';
    if (statusEl) statusEl.style.display = settings.minimized ? 'none' : '';
    if (drawer) {
      if (settings.minimized) drawer.classList.remove('ca-open');
      const drawerOpen = drawer.classList.contains('ca-open') && !settings.minimized;
      const workspace = isHistoryWs ? 'history' : isAnalysisWs ? 'analysis' : 'engine';
      if (drawer.dataset.workspace !== workspace) {
        drawer.dataset.workspace = workspace;
        if (drawerOpen) selectSettingsPane(shadowRoot, workspace);
      }
      container.classList.toggle('ca-drawer-open', drawerOpen);
      const settingsBtnEl = shadowRoot.getElementById('ca-settings-btn');
      if (settingsBtnEl) {
        settingsBtnEl.classList.toggle('ca-btn-active', drawerOpen);
        settingsBtnEl.setAttribute('aria-expanded', String(drawerOpen));
      }
    }

    const minBtn = shadowRoot.getElementById('ca-minimize-btn');
    if (minBtn) {
      minBtn.replaceChildren(createSvgIcon(settings.minimized ? ['M4 4h8v8H4z'] : ['M3.5 8h9']));
      minBtn.title = settings.minimized ? 'Restore' : 'Minimize';
    }

    const modeBtn = shadowRoot.getElementById('ca-mode-btn');
    if (modeBtn) {
      modeBtn.classList.toggle('ca-btn-active', settings.layoutMode === 'compact');
      modeBtn.title = settings.layoutMode === 'compact' ? 'Switch to Full Mode' : 'Switch to Compact Mode';
    }

    const pinBtn = shadowRoot.getElementById('ca-pin-btn');
    if (pinBtn) {
      pinBtn.classList.toggle('ca-btn-active', !!settings.pinned);
      pinBtn.title = settings.pinned ? 'Unpin panel position' : 'Pin panel position';
    }

    if (host) {
      host.style.display = settings.visible === false ? 'none' : '';
      applyPanelPosition(host, container, settings);
    }
  }

  function injectUI() {
    const initial = getSettings();

    // Create the host element
    const host = document.createElement('div');
    host.id = 'chess-assistant-host';
    host.style.cssText = `
      position: fixed;
      top: 16px;
      right: 16px;
      z-index: 2147483647;
      font-family: 'Inter', 'Segoe UI', system-ui, sans-serif;
    `;
    if (initial.visible === false) host.style.display = 'none';
    document.body.appendChild(host);

    // Attach Shadow DOM
    const shadow = host.attachShadow({ mode: 'open' });

    // Load our encapsulated styles inside shadow root
    const styleLink = document.createElement('link');
    styleLink.rel = 'stylesheet';
    styleLink.href = chrome.runtime.getURL('styles.css');
    shadow.appendChild(styleLink);

    // Flag to avoid double-init if both onload and timeout fire
    let uiInitialized = false;
    function tryInitUI() {
      if (uiInitialized) return;
      uiInitialized = true;
      initializeUI(shadow);
    }

    // Wait for styles to load, then initialize UI
    styleLink.onload = tryInitUI;
    styleLink.onerror = () => {
      console.warn('[Chess Assistant] styles.css failed to load via shadow link, initializing anyway.');
      tryInitUI();
    };
    setTimeout(tryInitUI, 500);
  }

  /**
   * Create a crisp inline SVG icon inside Shadow DOM safely (no innerHTML).
   */
  function createSvgIcon(paths, viewBox = '0 0 16 16') {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    for (const d of paths) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    }
    return svg;
  }

  /**
   * Build the complete UI inside the Shadow DOM root using safe DOM APIs.
   */
  function initializeUI(shadowRoot) {
    // ── Main Container ────────────────────────────────────────────────────
    const container = document.createElement('div');
    container.className = 'chess-assistant';
    container.id = 'chess-assistant-container';

    // ── Header / Window Chrome ────────────────────────────────────────────
    const header = document.createElement('div');
    header.className = 'ca-header';

    const headerTitle = document.createElement('div');
    headerTitle.className = 'ca-header-title';

    const brandMark = document.createElement('span');
    brandMark.className = 'ca-brand-mark';
    const knightSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    knightSvg.setAttribute('viewBox', '0 0 16 16');
    knightSvg.setAttribute('fill', 'currentColor');
    const knightPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    knightPath.setAttribute(
      'd',
      'M10.8 2.2c-.7-.5-1.7-.7-2.6-.4l-.9.3-.7-.7-.6 1.1C4.5 3.6 3.5 5.3 3.4 7.3l2.2.4c.2-.9.8-1.5 1.7-1.7-.2.9-.8 1.6-1.9 2.2-1.1.6-1.8 1.6-1.9 2.9H3v1.4h10v-1.4h-.6c-.2-1.9-.6-3.7-1.1-5.3.5-.7.7-1.6.4-2.5-.2-.5-.5-.9-.9-1.1ZM3 13.4V14.5h10v-1.1H3Z'
    );
    knightSvg.appendChild(knightPath);
    brandMark.appendChild(knightSvg);

    const titleText = document.createElement('span');
    titleText.className = 'ca-title-text';
    titleText.textContent = 'Chessio';

    const subtitle = document.createElement('span');
    subtitle.className = 'ca-subtitle';
    subtitle.textContent = 'Your chess companion.';
    titleText.title = 'Chessio 2.0';

    headerTitle.appendChild(brandMark);
    headerTitle.appendChild(titleText);
    headerTitle.appendChild(subtitle);

    const headerControls = document.createElement('div');
    headerControls.className = 'ca-header-controls';

    const modeBtn = document.createElement('button');
    modeBtn.className = 'ca-btn ca-mode-btn';
    modeBtn.id = 'ca-mode-btn';
    modeBtn.title = 'Switch to Compact Mode';
    modeBtn.appendChild(createSvgIcon(['M2.5 3.5h11v9h-11z', 'M2.5 7h11']));

    const pinBtn = document.createElement('button');
    pinBtn.className = 'ca-btn ca-pin-btn';
    pinBtn.id = 'ca-pin-btn';
    pinBtn.title = 'Pin panel position';
    pinBtn.appendChild(createSvgIcon(['M5.5 3h5l-1 4 2 2H4.5l2-2-1-4z', 'M8 9v4.5']));

    const settingsBtn = document.createElement('button');
    settingsBtn.className = 'ca-btn ca-settings-btn';
    settingsBtn.id = 'ca-settings-btn';
    settingsBtn.title = 'Appearance & Panel Settings';
    settingsBtn.appendChild(createSvgIcon([
      'M8 5.8a2.2 2.2 0 1 0 0 4.4 2.2 2.2 0 0 0 0-4.4z',
      'M8 2v1.4M8 12.6V14M2 8h1.4M12.6 8H14M3.8 3.8l1 1M11.2 11.2l1 1M12.2 3.8l-1 1M4.8 11.2l-1 1',
    ]));

    const flipBtn = document.createElement('button');
    flipBtn.className = 'ca-btn ca-flip-btn';
    flipBtn.id = 'ca-flip-btn';
    flipBtn.title = 'Flip board / switch your side';
    flipBtn.appendChild(createSvgIcon(['M5 3v10M5 3L3 5M5 3l2 2M11 13V3M11 13l-2-2M11 13l2-2']));

    const minimizeBtn = document.createElement('button');
    minimizeBtn.className = 'ca-btn ca-minimize-btn';
    minimizeBtn.id = 'ca-minimize-btn';
    minimizeBtn.title = 'Minimize';
    minimizeBtn.appendChild(createSvgIcon(['M3.5 8h9']));

    const closeBtn = document.createElement('button');
    closeBtn.className = 'ca-btn ca-close-btn';
    closeBtn.id = 'ca-close-btn';
    closeBtn.title = 'Hide panel';
    closeBtn.appendChild(createSvgIcon(['M4 4l8 8M12 4l-8 8']));

    const moreBtn = document.createElement('button');
    moreBtn.className = 'ca-btn ca-window-more';
    moreBtn.type = 'button';
    moreBtn.textContent = '•••';
    moreBtn.title = 'Panel options';
    moreBtn.setAttribute('aria-label', moreBtn.title);
    const extra = document.createElement('div');
    extra.className = 'ca-window-extra';
    extra.appendChild(modeBtn);
    extra.appendChild(pinBtn);
    extra.appendChild(flipBtn);
    extra.appendChild(minimizeBtn);
    const expandHeader = open => {
      headerControls.classList.toggle('ca-expanded', open);
      moreBtn.setAttribute('aria-expanded', String(open));
    };
    expandHeader(false);
    moreBtn.addEventListener('click', () => expandHeader(!headerControls.classList.contains('ca-expanded')));
    extra.addEventListener('click', () => expandHeader(false));
    headerControls.addEventListener('keydown', e => {
      if (e.key === 'Escape') { expandHeader(false); moreBtn.focus(); }
    });
    headerControls.addEventListener('focusout', e => {
      if (!headerControls.contains(e.relatedTarget)) expandHeader(false);
    });
    headerControls.appendChild(moreBtn);
    headerControls.appendChild(extra);
    headerControls.appendChild(settingsBtn);
    headerControls.appendChild(closeBtn);

    header.appendChild(headerTitle);
    header.appendChild(headerControls);

    // ── Workspace Bar (Prominent Live Engine <-> Analysis Switcher) ────────
    const workspaceBar = document.createElement('div');
    workspaceBar.className = 'ca-workspace-bar';
    workspaceBar.id = 'ca-workspace-bar';

    const wsLiveBtn = document.createElement('button');
    wsLiveBtn.type = 'button';
    wsLiveBtn.className = 'ca-ws-tab ca-active';
    wsLiveBtn.id = 'ca-ws-live-btn';
    wsLiveBtn.dataset.workspaceTab = 'live';
    wsLiveBtn.textContent = 'Live';

    const wsAnalysisBtn = document.createElement('button');
    wsAnalysisBtn.type = 'button';
    wsAnalysisBtn.className = 'ca-ws-tab';
    wsAnalysisBtn.id = 'ca-ws-analysis-btn';
    wsAnalysisBtn.dataset.workspaceTab = 'analysis';
    const wsAnLabel = document.createElement('span');
    wsAnLabel.textContent = 'Analysis';
    const wsAnBadge = document.createElement('span');
    wsAnBadge.className = 'ca-ws-badge ca-hidden';
    wsAnBadge.id = 'ca-ws-analysis-badge';
    wsAnalysisBtn.appendChild(wsAnLabel);
    wsAnalysisBtn.appendChild(wsAnBadge);

    workspaceBar.appendChild(wsLiveBtn);
    workspaceBar.appendChild(wsAnalysisBtn);

    const wsHistoryBtn = document.createElement('button');
    wsHistoryBtn.type = 'button';
    wsHistoryBtn.className = 'ca-ws-tab';
    wsHistoryBtn.id = 'ca-ws-history-btn';
    wsHistoryBtn.dataset.workspaceTab = 'history';
    const wsHistLabel = document.createElement('span');
    wsHistLabel.textContent = 'History';
    const wsHistBadge = document.createElement('span');
    wsHistBadge.className = 'ca-ws-badge ca-hidden';
    wsHistBadge.id = 'ca-ws-history-badge';
    wsHistoryBtn.appendChild(wsHistLabel);
    wsHistoryBtn.appendChild(wsHistBadge);
    workspaceBar.appendChild(wsHistoryBtn);

    // ── Secondary Analysis Control Strip ──────────────────────────────────
    const toolbar = document.createElement('div');
    toolbar.className = 'ca-toolbar';
    toolbar.id = 'ca-toolbar';

    const toolbarLeft = document.createElement('div');
    toolbarLeft.className = 'ca-toolbar-group';

    const eloWrap = document.createElement('label');
    eloWrap.className = 'ca-select-wrap';
    eloWrap.title = "Engine strength — match your opponent's Elo so suggested moves look human";
    const eloLabel = document.createElement('span');
    eloLabel.className = 'ca-select-label';
    eloLabel.textContent = 'Elo';
    const eloSelect = document.createElement('select');
    eloSelect.className = 'ca-elo-select';
    eloSelect.id = 'ca-elo-select';
    const eloOptions = [
      { v: 3600, label: 'Max' },
      { v: 2800, label: '2800' },
      { v: 2400, label: '2400' },
      { v: 2000, label: '2000' },
      { v: 1600, label: '1600' },
      { v: 1320, label: '1320' },
      { v: 1000, label: '~1000' },
      { v: 800, label: '~800' },
      { v: 600, label: '~600' },
      { v: 400, label: '~400' },
      { v: 250, label: '~250' },
    ];
    for (const o of eloOptions) {
      const opt = document.createElement('option');
      opt.value = String(o.v);
      opt.textContent = o.label;
      if (o.v === 3600) opt.selected = true;
      eloSelect.appendChild(opt);
    }
    eloWrap.appendChild(eloLabel);
    eloWrap.appendChild(eloSelect);

    const depthWrap = document.createElement('label');
    depthWrap.className = 'ca-select-wrap';
    depthWrap.title = 'Analysis Depth';
    const depthLabel = document.createElement('span');
    depthLabel.className = 'ca-select-label';
    depthLabel.textContent = 'Depth';
    const depthSelect = document.createElement('select');
    depthSelect.className = 'ca-depth-select';
    depthSelect.id = 'ca-depth-select';
    for (const d of [10, 12, 14, 16, 18, 20, 22, 24]) {
      const opt = document.createElement('option');
      opt.value = String(d);
      opt.textContent = `D${d}`;
      if (d === 18) opt.selected = true;
      depthSelect.appendChild(opt);
    }
    depthWrap.appendChild(depthLabel);
    depthWrap.appendChild(depthSelect);

    toolbarLeft.appendChild(eloWrap);
    toolbarLeft.appendChild(depthWrap);

    const toolbarRight = document.createElement('div');
    toolbarRight.className = 'ca-toolbar-group';

    const colorSwitch = document.createElement('div');
    colorSwitch.className = 'ca-color-switch';
    colorSwitch.id = 'ca-color-switch';
    colorSwitch.setAttribute('role', 'group');
    colorSwitch.setAttribute('aria-label', 'Player color');
    for (const opt of [
      { id: 'auto', label: 'Auto', title: 'Auto-detect player color' },
      { id: 'white', label: '♔', title: 'Force player color: White' },
      { id: 'black', label: '♚', title: 'Force player color: Black' },
    ]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ca-color-seg';
      btn.dataset.playerColor = opt.id;
      btn.textContent = opt.label;
      btn.title = opt.title;
      colorSwitch.appendChild(btn);
    }

    const myMovesBtn = document.createElement('button');
    myMovesBtn.className = 'ca-btn ca-mymoves-btn ca-toggle-on';
    myMovesBtn.id = 'ca-mymoves-btn';
    myMovesBtn.title = "Only show YOUR best moves (hide opponent's)";
    const myMovesDot = document.createElement('span');
    myMovesDot.className = 'ca-mymoves-dot';
    const myMovesText = document.createElement('span');
    myMovesText.textContent = 'My Turn';
    myMovesBtn.appendChild(myMovesDot);
    myMovesBtn.appendChild(myMovesText);

    toolbarRight.appendChild(colorSwitch);
    toolbarRight.appendChild(myMovesBtn);

    const assistBar = document.createElement('div');
    assistBar.className = 'ca-assist-bar';
    assistBar.id = 'ca-assist-bar';

    const assistLeft = document.createElement('div');
    assistLeft.className = 'ca-toolbar-group';

    const suggestToggleBtn = document.createElement('button');
    suggestToggleBtn.type = 'button';
    suggestToggleBtn.className = 'ca-assist-pill';
    suggestToggleBtn.id = 'ca-suggest-toggle-btn';
    suggestToggleBtn.title = 'Toggle Suggestion Mode (explore candidate moves & explanations)';
    suggestToggleBtn.textContent = 'Suggest';

    const threatsToggleBtn = document.createElement('button');
    threatsToggleBtn.type = 'button';
    threatsToggleBtn.className = 'ca-assist-pill';
    threatsToggleBtn.id = 'ca-threats-toggle-btn';
    threatsToggleBtn.title = 'Toggle Threat Detection (highlight hanging, attacked, and tactical squares)';
    const threatsBtnLabel = document.createElement('span');
    threatsBtnLabel.textContent = 'Threats';
    const threatsCountBadge = document.createElement('span');
    threatsCountBadge.className = 'ca-assist-count ca-hidden';
    threatsCountBadge.id = 'ca-threats-count';
    threatsCountBadge.textContent = '0';
    threatsToggleBtn.appendChild(threatsBtnLabel);
    threatsToggleBtn.appendChild(threatsCountBadge);

    const analysisToggleBtn = document.createElement('button');
    analysisToggleBtn.type = 'button';
    analysisToggleBtn.className = 'ca-assist-pill';
    analysisToggleBtn.id = 'ca-analysis-toggle-btn';
    analysisToggleBtn.title = 'Toggle Advanced Analysis (Graph, Move History, Variations, Opening/Endgame, PGN/FEN)';
    analysisToggleBtn.textContent = 'Analysis';

    assistLeft.appendChild(suggestToggleBtn);
    assistLeft.appendChild(threatsToggleBtn);
    assistLeft.appendChild(analysisToggleBtn);

    const assistRight = document.createElement('div');
    assistRight.className = 'ca-toolbar-group';

    const blindToggleBtn = document.createElement('button');
    blindToggleBtn.type = 'button';
    blindToggleBtn.className = 'ca-assist-pill';
    blindToggleBtn.id = 'ca-blind-toggle-btn';
    blindToggleBtn.title = 'Toggle Blind Mode (mask pieces & run visualization/coordinate drills)';
    blindToggleBtn.textContent = 'Blind';

    const puzzleToggleBtn = document.createElement('button');
    puzzleToggleBtn.type = 'button';
    puzzleToggleBtn.className = 'ca-assist-pill';
    puzzleToggleBtn.id = 'ca-puzzle-toggle-btn';
    puzzleToggleBtn.title = 'Toggle Puzzle & Tactical Training Mode';
    puzzleToggleBtn.textContent = 'Puzzles';

    const coachToggleBtn = document.createElement('button');
    coachToggleBtn.type = 'button';
    coachToggleBtn.className = 'ca-assist-pill';
    coachToggleBtn.id = 'ca-coach-toggle-btn';
    coachToggleBtn.title = 'Toggle AI Coach Explanations & Learning Assistant';
    coachToggleBtn.textContent = 'Coach';

    assistRight.appendChild(coachToggleBtn);
    assistRight.appendChild(blindToggleBtn);
    assistRight.appendChild(puzzleToggleBtn);

    assistBar.appendChild(assistLeft);
    assistBar.appendChild(assistRight);

    const toolsButton = document.createElement('button');
    toolsButton.className = 'ca-tools-button';
    toolsButton.type = 'button';
    toolsButton.textContent = 'Game tools  ▾';
    toolsButton.setAttribute('aria-expanded', 'false');
    toolsButton.addEventListener('click', () => {
      const open = !toolbar.classList.contains('ca-tools-open');
      toolbar.classList.toggle('ca-tools-open', open);
      toolsButton.setAttribute('aria-expanded', String(open));
      toolsButton.textContent = open ? 'Game tools  ▴' : 'Game tools  ▾';
    });
    toolbar.appendChild(toolsButton);
    const autoPlay = reviewElement(toolbar, 'button', 'ca-tools-button ca-practice-launch', 'Auto Play');
    autoPlay.id = 'ca-practice-launch';
    autoPlay.title = 'Play both sides on a local copy of this position in Chessio';
    toolbar.appendChild(toolbarLeft);
    toolbar.appendChild(toolbarRight);
    toolbar.appendChild(assistBar);

    // ── Body (Mini-Board + Eval Bar) ──────────────────────────────────────
    const body = document.createElement('div');
    body.className = 'ca-body';
    body.id = 'ca-body';

    const evalBar = document.createElement('div');
    evalBar.className = 'ca-eval-bar';
    evalBar.id = 'ca-eval-bar';
    const evalFill = document.createElement('div');
    evalFill.className = 'ca-eval-fill';
    evalFill.id = 'ca-eval-fill';
    const evalLabel = document.createElement('div');
    evalLabel.className = 'ca-eval-label ca-eval-bottom';
    evalLabel.id = 'ca-eval-label';
    evalLabel.textContent = '0.0';
    evalBar.appendChild(evalFill);
    evalBar.appendChild(evalLabel);

    const boardContainer = document.createElement('div');
    boardContainer.className = 'ca-board-container';
    boardContainer.id = 'ca-board-container';

    const boardGrid = document.createElement('div');
    boardGrid.className = 'ca-board';
    boardGrid.id = 'ca-board';

    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const square = document.createElement('div');
        const isLight = (row + col) % 2 === 0;
        square.className = `ca-square ${isLight ? 'ca-light' : 'ca-dark'}`;
        square.dataset.row = row;
        square.dataset.col = col;
        boardGrid.appendChild(square);
      }
    }

    const arrowSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    arrowSvg.setAttribute('class', 'ca-arrows');
    arrowSvg.setAttribute('id', 'ca-arrows');
    arrowSvg.setAttribute('viewBox', '0 0 280 280');
    arrowSvg.setAttribute('preserveAspectRatio', 'xMidYMid meet');

    boardContainer.appendChild(boardGrid);
    boardContainer.appendChild(arrowSvg);

    body.appendChild(evalBar);
    body.appendChild(boardContainer);

    // ── Footer (Best Move + PV lines + Status) ────────────────────────────
    const footer = document.createElement('div');
    footer.className = 'ca-footer';
    footer.id = 'ca-footer';

    const bestCard = document.createElement('div');
    bestCard.className = 'ca-best-move-card';
    bestCard.id = 'ca-best-move-card';

    const bestLeft = document.createElement('div');
    bestLeft.className = 'ca-best-move-left';

    const bestEval = document.createElement('span');
    bestEval.className = 'ca-best-eval-badge';
    bestEval.id = 'ca-best-eval';
    bestEval.textContent = '0.0';

    const bestInfo = document.createElement('div');
    bestInfo.className = 'ca-best-move-info';
    const bestLabel = document.createElement('span');
    bestLabel.className = 'ca-best-label';
    bestLabel.id = 'ca-best-label';
    bestLabel.textContent = 'Best Move';
    const bestValue = document.createElement('span');
    bestValue.className = 'ca-best-move-value';
    bestValue.id = 'ca-best-move-value';
    bestValue.textContent = 'Waiting…';
    bestInfo.appendChild(bestLabel);
    bestInfo.appendChild(bestValue);

    bestLeft.appendChild(bestEval);
    bestLeft.appendChild(bestInfo);

    const bestDepth = document.createElement('span');
    bestDepth.className = 'ca-best-depth-pill';
    bestDepth.id = 'ca-best-depth';
    bestDepth.textContent = 'D18';

    const analyzeBtn = document.createElement('button');
    analyzeBtn.className = 'ca-btn';
    analyzeBtn.id = 'ca-analyze-btn';
    analyzeBtn.title = 'Analyze position (Alt+A)';
    analyzeBtn.appendChild(createSvgIcon(['M5 3.5l8 4.5-8 4.5z']));

    const stopBtn = document.createElement('button');
    stopBtn.className = 'ca-btn';
    stopBtn.id = 'ca-stop-btn';
    stopBtn.title = 'Stop analysis (Alt+S)';
    stopBtn.appendChild(createSvgIcon(['M4.5 4.5h7v7h-7z']));

    const bestActions = document.createElement('div');
    bestActions.className = 'ca-toolbar-group';
    bestActions.appendChild(bestDepth);
    bestActions.appendChild(analyzeBtn);
    bestActions.appendChild(stopBtn);

    bestCard.appendChild(bestLeft);
    bestCard.appendChild(bestActions);

    const pvLinesEl = document.createElement('div');
    pvLinesEl.className = 'ca-pv-lines';
    pvLinesEl.id = 'ca-pv-lines';
    const pvInitMsg = document.createElement('div');
    pvInitMsg.className = 'ca-pv-line ca-pv-loading';
    pvInitMsg.textContent = 'Waiting for position...';
    pvLinesEl.appendChild(pvInitMsg);

    const gameOverBanner = document.createElement('div');
    gameOverBanner.className = 'ca-gameover-banner ca-hidden';
    gameOverBanner.id = 'ca-gameover-banner';

    const statusBar = document.createElement('div');
    statusBar.className = 'ca-status ca-status-bar-shell';
    statusBar.id = 'ca-status';
    const statusDot = document.createElement('span');
    statusDot.className = 'ca-status-dot';
    const statusText = document.createElement('span');
    statusText.className = 'ca-status-text';
    statusText.textContent = 'Initializing engine...';
    statusBar.appendChild(statusDot);
    statusBar.appendChild(statusText);

    const neuralPanel = document.createElement('div');
    neuralPanel.className = 'ca-neural-panel ca-hidden';
    neuralPanel.id = 'ca-neural-panel';

    const suggestPanel = document.createElement('div');
    suggestPanel.className = 'ca-suggest-panel ca-hidden';
    suggestPanel.id = 'ca-suggest-panel';

    const threatPanel = document.createElement('div');
    threatPanel.className = 'ca-threat-panel ca-hidden';
    threatPanel.id = 'ca-threat-panel';

    const analysisPanel = document.createElement('div');
    analysisPanel.className = 'ca-analysis-panel ca-hidden';
    analysisPanel.id = 'ca-analysis-panel';

    const coachPanel = document.createElement('div');
    coachPanel.className = 'ca-coach-panel ca-hidden';
    coachPanel.id = 'ca-coach-panel';

    const blindPanel = document.createElement('div');
    blindPanel.className = 'ca-blind-panel ca-hidden';
    blindPanel.id = 'ca-blind-panel';

    const puzzlePanel = document.createElement('div');
    puzzlePanel.className = 'ca-puzzle-panel ca-hidden';
    puzzlePanel.id = 'ca-puzzle-panel';

    const historyPanel = document.createElement('div');
    historyPanel.className = 'ca-history-panel ca-hidden';
    historyPanel.id = 'ca-history-panel';

    footer.appendChild(gameOverBanner);
    footer.appendChild(bestCard);
    const linesButton = document.createElement('button');
    linesButton.className = 'ca-lines-button';
    linesButton.type = 'button';
    linesButton.textContent = 'Show more lines  ▾';
    linesButton.setAttribute('aria-expanded', 'false');
    linesButton.addEventListener('click', () => {
      const open = !pvLinesEl.classList.contains('ca-lines-open');
      pvLinesEl.classList.toggle('ca-lines-open', open);
      linesButton.setAttribute('aria-expanded', String(open));
      linesButton.textContent = open ? 'Hide extra lines  ▴' : 'Show more lines  ▾';
    });
    footer.appendChild(linesButton);
    footer.appendChild(pvLinesEl);
    footer.appendChild(neuralPanel);
    footer.appendChild(suggestPanel);
    footer.appendChild(threatPanel);
    footer.appendChild(analysisPanel);
    footer.appendChild(coachPanel);
    footer.appendChild(blindPanel);
    footer.appendChild(puzzlePanel);
    footer.appendChild(historyPanel);

    const settingsDrawer = buildSettingsDrawer();

    const toastEl = document.createElement('div');
    toastEl.className = 'ca-toast';
    toastEl.id = 'ca-toast';

    const mainScroll = document.createElement('div');
    mainScroll.className = 'ca-main-scroll';
    mainScroll.id = 'ca-main-scroll';

    const mainGrid = document.createElement('div');
    mainGrid.className = 'ca-main-grid';
    mainGrid.id = 'ca-main-grid';
    mainGrid.appendChild(body);
    mainGrid.appendChild(footer);

    mainScroll.appendChild(settingsDrawer);
    mainScroll.appendChild(toolbar);
    mainScroll.appendChild(mainGrid);

    const resizeHandle = document.createElement('div');
    resizeHandle.className = 'ca-resize-handle';
    resizeHandle.id = 'ca-resize-handle';
    resizeHandle.dataset.resizeDir = 'se';
    resizeHandle.title = 'Drag corner to resize width & height';

    // ── Assemble ──────────────────────────────────────────────────────────
    container.appendChild(header);
    container.appendChild(workspaceBar);
    container.appendChild(mainScroll);
    container.appendChild(statusBar);
    const paste = reviewElement(container, 'div', 'ca-quick-import');
    const draft = reviewElement(paste, 'textarea', 'ca-quick-draft');
    draft.id = 'ca-quick-draft';
    draft.placeholder = 'Paste PGN or FEN…';
    draft.setAttribute('aria-label', 'Paste a PGN game or FEN position');
    draft.rows = 1;
    draft.spellcheck = false;
    const submit = reviewElement(paste, 'button', 'ca-quick-submit', '↑');
    submit.id = 'ca-quick-submit';
    submit.title = 'Open in Analysis';
    submit.setAttribute('aria-label', submit.title);
    const error = reviewElement(paste, 'div', 'ca-quick-error');
    error.setAttribute('role','alert');
    const openDraft = () => {
      const raw = draft.value.trim();
      const chess = chessApi();
      if (!raw) { draft.focus(); return; }
      if (!chess.parseFEN(raw) && !chess.parsePGN(raw).moves.length) {
        error.textContent = 'Paste a PGN move list or a valid FEN position.';
        draft.focus();
        return;
      }
      wsAnalysisBtn.click();
      const result = loadImportedPGNOrFEN(shadowRoot, raw, null, { closeIo: true });
      if (result.ok) {
        draft.value = '';
        error.textContent = '';
        mainScroll.scrollTop = 0;
      } else error.textContent = result.error || 'Check the game text and try again.';
    };
    draft.addEventListener('input', () => { error.textContent = ''; });
    draft.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); openDraft(); }
    });
    submit.addEventListener('click', openDraft);
    container.appendChild(toastEl);

    for (const dir of ['n', 's', 'w', 'e', 'nw', 'ne', 'sw']) {
      const edge = document.createElement('div');
      edge.className = `ca-resize-edge ca-resize-edge-${dir}`;
      edge.dataset.resizeDir = dir;
      edge.title = 'Drag to resize panel';
      container.appendChild(edge);
    }
    container.appendChild(resizeHandle);
    shadowRoot.appendChild(container);

    // ── Apply persisted preferences immediately ───────────────────────────
    const initialSettings = getSettings();
    engineElo = initialSettings.elo;
    analysisDepth = initialSettings.depth;
    myMovesOnly = initialSettings.myMovesOnly;
    eloSelect.value = String(engineElo);
    eloSelect.classList.toggle('ca-elo-limited', engineElo < 3600);
    depthSelect.value = String(analysisDepth);
    myMovesBtn.classList.toggle('ca-toggle-on', myMovesOnly);
    bestDepth.textContent = `D${analysisDepth}`;

    const host = document.getElementById('chess-assistant-host');
    applyVisualSettings(shadowRoot, host, container, initialSettings);
    syncSettingsDrawerUI(shadowRoot, initialSettings);

    // ── Wire up event listeners ───────────────────────────────────────────
    setupUIEventListeners(shadowRoot, container);
    if (initialSettings.blindMode) refreshBlindModeView(shadowRoot);
    if (initialSettings.puzzleMode) startOrRefreshPuzzleMode(shadowRoot, false);
    if (initialSettings.advancedAnalysis && !initialSettings.puzzleMode) refreshAnalysisPanel(shadowRoot);
    refreshCoachPanel(shadowRoot);
    refreshHistoryBadge(shadowRoot);

    // ── Expose UI API for content script ──────────────────────────────────
    window.__chessAssistantUI = {
      shadowRoot,
      container,
      updateBoard: (fen, playerColor) => updateMiniBoard(shadowRoot, fen, playerColor),
      updateEval: (score) => updateEvalBar(shadowRoot, score),
      updateArrows: (lines, playerColor) => updateArrows(shadowRoot, lines, playerColor),
      updatePVLines: (lines, fen = lastFEN) => updatePVLines(shadowRoot, lines, fen),
      setStatus: (text, stateOrActive) => setStatus(shadowRoot, text, stateOrActive),
      toggle: () => toggleUI(container),
      setDepth: (d) => { analysisDepth = d; },
      setElo: (e) => { engineElo = e; },
    };
  }

  // ===========================================================================
  // UI UPDATE FUNCTIONS
  // ===========================================================================

  /**
   * Unicode chess pieces for rendering on the mini-board.
   * We use the SOLID (filled) glyph set for BOTH colors and distinguish white
   * vs. black purely via CSS fill + outline (.ca-white-piece / .ca-black-piece).
   * Mixing the outline glyphs (♔♕♖) for white with solid glyphs for black looks
   * inconsistent and thin — solid silhouettes read far cleaner at small sizes.
   */
  const PIECE_UNICODE = {
    K: '♚', Q: '♛', R: '♜', B: '♝', N: '♞', P: '♟',
    k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟',
  };

  /**
   * Update the mini-board squares with the current FEN position.
   */
  function updateMiniBoard(shadowRoot, fen, playerColor) {
    const boardEl = shadowRoot.getElementById('ca-board');
    if (!boardEl) return;

    const settings = getSettings();
    const bApi = blindApi();
    const resolvedPlayer = detectPlayerColor();
    const isPeeking = blindPeekUntil > Date.now();
    const hideBlindCoords = !!(bApi && settings.blindMode && settings.blindHideCoords && !isPeeking);
    boardEl.classList.toggle('ca-blind-hide-coords', hideBlindCoords);
    boardEl.classList.toggle('ca-board-hide-coords', settings.boardShowCoords === false);

    const interactive = !!(
      (settings.puzzleMode && puzzleSession && puzzleSession.status !== 'solved') ||
      (settings.blindMode && blindDrill && blindDrill.subKind !== 'identify_square') ||
      (settings.advancedAnalysis && !settings.puzzleMode)
    );
    boardEl.classList.toggle('ca-board-interactive', interactive);

    // Parse FEN position part (before the space)
    const positionPart = fen.split(' ')[0];
    const ranks = positionPart.split('/');

    const squares = boardEl.querySelectorAll('.ca-square');
    const isFlipped = playerColor === 'black';
    const reviewedMove = settings.advancedAnalysis && reviewView === 'guided' && !variationExplorer
      ? gameMoves[(gameCursor < 0 ? gameMoves.length : gameCursor) - 1]?.uci : null;
    // Follow the rendered board, including manual flips, without negating White's score.
    shadowRoot.getElementById('ca-eval-bar')?.classList.toggle('ca-black-bottom', isFlipped);

    for (let row = 0; row < 8; row++) {
      const rank = ranks[row];
      let col = 0;
      let charIdx = 0;

      // Build the rank data
      const rankData = [];
      while (charIdx < rank.length) {
        const ch = rank[charIdx];
        if (ch >= '1' && ch <= '8') {
          const emptyCount = parseInt(ch, 10);
          for (let e = 0; e < emptyCount; e++) {
            rankData.push(null);
          }
        } else {
          rankData.push(ch);
        }
        charIdx++;
      }

      // Fill squares
      for (col = 0; col < 8; col++) {
        let displayRow = isFlipped ? 7 - row : row;
        let displayCol = isFlipped ? 7 - col : col;
        const squareIdx = displayRow * 8 + displayCol;
        const square = squares[squareIdx];
        if (!square) continue;

        const sqName = String.fromCharCode(97 + col) + String(8 - row);
        square.dataset.sq = sqName;

        const piece = rankData[col] || null;
        const hidePiece = !!(piece && bApi && settings.blindMode && !isPeeking && bApi.shouldHidePiece(piece, settings, resolvedPlayer));
        square.textContent = (piece && !hidePiece) ? (PIECE_UNICODE[piece] || '') : '';
        square.className = `ca-square ${
          (displayRow + displayCol) % 2 === 0 ? 'ca-light' : 'ca-dark'
        }`;
        if (reviewedMove && [reviewedMove.slice(0,2), reviewedMove.slice(2,4)].includes(sqName)) {
          square.classList.add('ca-reviewed-square');
        }
        if (piece && !hidePiece) {
          square.classList.add(piece === piece.toUpperCase() ? 'ca-white-piece' : 'ca-black-piece');
        } else if (hidePiece) {
          square.classList.add('ca-blind-masked');
        }

        // Edge coordinate labels (updated automatically when flipped)
        if (displayCol === 0) {
          square.dataset.rankLabel = String(8 - row);
        } else {
          delete square.dataset.rankLabel;
        }
        if (displayRow === 7) {
          square.dataset.fileLabel = String.fromCharCode(97 + col);
        } else {
          delete square.dataset.fileLabel;
        }
      }
    }

    applyBoardHighlights(shadowRoot);
  }

  /**
   * Update the evaluation bar fill and label.
   *
   * @param {Object} score - { type: "cp"|"mate", value: number }
   *   cp: centipawns (positive = white advantage)
   *   mate: moves to mate (positive = white mates, negative = black mates)
   */
  function updateEvalBar(shadowRoot, score) {
    const fill = shadowRoot.getElementById('ca-eval-fill');
    const label = shadowRoot.getElementById('ca-eval-label');
    if (!fill || !label) return;

    let percentage, displayText;

    if (score.type === 'mate') {
      // Mate score — snap to the extreme (preserving winner on mate 0)
      if (score.value === 0) {
        if (score.winner === 'black') {
          percentage = 0;
          displayText = '#';
        } else {
          percentage = 100;
          displayText = '#';
        }
      } else if (score.value > 0) {
        percentage = 100;
        displayText = `M${score.value}`;
      } else {
        percentage = 0;
        displayText = `M${Math.abs(score.value)}`;
      }
    } else {
      // Centipawn score — map to 0-100% range
      // Clamp to ±1000cp for visual display
      const cp = Math.max(-1000, Math.min(1000, score.value));

      // Convert: +1000cp → 100%, 0cp → 50%, -1000cp → 0%
      percentage = ((cp + 1000) / 2000) * 100;

      // Display as pawns (e.g., +1.23, -0.50)
      const pawns = score.value / 100;
      displayText = (pawns >= 0 ? '+' : '') + pawns.toFixed(1);
    }

    fill.style.height = `${percentage}%`;
    fill.style.setProperty('--ca-eval-pct', `${percentage}%`);
    const evalBarEl = shadowRoot.getElementById('ca-eval-bar');
    if (evalBarEl) evalBarEl.style.setProperty('--ca-eval-pct', `${percentage}%`);
    label.textContent = displayText;

    // Position the score label inside the dominant region for high legibility
    label.classList.remove('ca-eval-top', 'ca-eval-bottom');
    if (percentage >= 50) {
      label.classList.add('ca-eval-bottom');
    } else {
      label.classList.add('ca-eval-top');
    }
  }

  function getArrowPalette(settings) {
    const accentHex = {
      emerald: '#4ade80',
      sky: '#38bdf8',
      silver: '#e2e8f0',
      amber: '#fbbf24',
      violet: '#c084fc',
      rose: '#fb7185',
    };
    const style = (settings && settings.arrowStyle) || 'classic';
    if (style === 'monochrome') {
      return ['#f8fafc', '#cbd5e1', '#94a3b8', '#64748b', '#475569'];
    }
    if (style === 'accent') {
      const main = accentHex[(settings && settings.accentColor) || 'emerald'] || '#4ade80';
      return [main, '#e2e8f0', '#94a3b8', '#64748b', '#475569'];
    }
    return ['#4ade80', '#eab308', '#fb923c', '#60a5fa', '#c084fc'];
  }

  function updateArrows(shadowRoot, lines, playerColor) {
    const svg = shadowRoot.getElementById('ca-arrows');
    if (!svg) return;

    // Clear all existing arrows
    svg.replaceChildren();

    const settings = getSettings();
    if (settings.showArrows === false) return;
    if (settings.blindMode && settings.blindHideArrows && !(blindPeekUntil > Date.now())) {
      return;
    }

    if (!lines || lines.length === 0) return;

    const squareSize = 280 / 8; // 35px per square
    const isFlipped  = playerColor === 'black';
    const palette = getArrowPalette(settings);
    const baseOp = typeof settings.arrowOpacity === 'number' ? settings.arrowOpacity : 0.94;

    // Arrow visual styles for up to 5 MultiPV lines
    const arrowStyles = [
      { color: palette[0], shaft: 5.5, headSize: 13, opacity: baseOp },
      { color: palette[1], shaft: 3.5, headSize: 10, opacity: Number((baseOp * 0.85).toFixed(2)) },
      { color: palette[2], shaft: 2.5, headSize:  8, opacity: Number((baseOp * 0.70).toFixed(2)) },
      { color: palette[3], shaft: 2.2, headSize:  7, opacity: Number((baseOp * 0.58).toFixed(2)) },
      { color: palette[4], shaft: 2.0, headSize: 6.5, opacity: Number((baseOp * 0.52).toFixed(2)) },
    ];

    /**
     * Draw a single arrow (shaft + filled triangular arrowhead) using only
     * <line> and <polygon>. No SVG <marker> or url() references needed —
     * those are broken inside Shadow DOM in Chrome.
     *
     * The arrowhead is a triangle whose tip lands exactly at (tx, ty) and
     * whose base is centred on the shaft direction.
     */
    function drawArrow(x1, y1, tx, ty, style) {
      const dx   = tx - x1;
      const dy   = ty - y1;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < 1) return; // zero-length move (shouldn't happen)

      // Unit vector along the arrow
      const ux = dx / dist;
      const uy = dy / dist;

      // Perpendicular unit vector (for the base of the arrowhead triangle)
      const px = -uy;
      const py =  ux;

      const hs = style.headSize;  // half-width of arrowhead base
      const hl = hs * 1.8;        // length of arrowhead along the shaft

      // Arrowhead tip  = (tx, ty)
      // Arrowhead base = tip moved back by hl along the shaft
      const bx = tx - ux * hl;
      const by = ty - uy * hl;

      // Shaft runs from (x1,y1) to the arrowhead base (so the head sits on top)
      const shaftX2 = bx + ux * (hs * 0.3); // slight overlap for clean join
      const shaftY2 = by + uy * (hs * 0.3);

      // Draw dark halo behind shaft + arrowhead for contrast on light/dark squares
      const haloShaft = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      haloShaft.setAttribute('x1', x1.toFixed(2));
      haloShaft.setAttribute('y1', y1.toFixed(2));
      haloShaft.setAttribute('x2', shaftX2.toFixed(2));
      haloShaft.setAttribute('y2', shaftY2.toFixed(2));
      haloShaft.setAttribute('stroke', 'rgba(14, 15, 19, 0.55)');
      haloShaft.setAttribute('stroke-width', (style.shaft + 2).toFixed(1));
      haloShaft.setAttribute('stroke-linecap', 'round');
      svg.appendChild(haloShaft);

      // Draw shaft
      const shaft = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      shaft.setAttribute('x1', x1.toFixed(2));
      shaft.setAttribute('y1', y1.toFixed(2));
      shaft.setAttribute('x2', shaftX2.toFixed(2));
      shaft.setAttribute('y2', shaftY2.toFixed(2));
      shaft.setAttribute('stroke',         style.color);
      shaft.setAttribute('stroke-width',   style.shaft);
      shaft.setAttribute('stroke-opacity', style.opacity);
      shaft.setAttribute('stroke-linecap', 'round');
      svg.appendChild(shaft);

      // Draw arrowhead triangle: tip, left-base, right-base
      const pts = [
        `${tx.toFixed(2)},${ty.toFixed(2)}`,
        `${(bx + px * hs).toFixed(2)},${(by + py * hs).toFixed(2)}`,
        `${(bx - px * hs).toFixed(2)},${(by - py * hs).toFixed(2)}`,
      ].join(' ');

      const head = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
      head.setAttribute('points',        pts);
      head.setAttribute('fill',          style.color);
      head.setAttribute('fill-opacity',  style.opacity);
      head.setAttribute('stroke',        'rgba(14, 15, 19, 0.45)');
      head.setAttribute('stroke-width',  '0.9');
      head.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(head);
    }

    for (let i = 0; i < Math.min(lines.length, arrowStyles.length); i++) {
      const line = lines[i];
      if (!line.pv || line.pv.length === 0) continue;

      const move = line.pv[0]; // e.g. "e2e4"
      if (!move || move.length < 4) continue;

      // Parse UCI notation → 0-based file/rank
      const fromFile = move.charCodeAt(0) - 97; // a=0 … h=7
      const fromRank = parseInt(move[1], 10) - 1;
      const toFile   = move.charCodeAt(2) - 97;
      const toRank   = parseInt(move[3], 10) - 1;

      // Board → SVG pixel (centre of each square)
      let x1, y1, x2, y2;
      if (isFlipped) {
        x1 = (7 - fromFile) * squareSize + squareSize / 2;
        y1 = fromRank       * squareSize + squareSize / 2;
        x2 = (7 - toFile)   * squareSize + squareSize / 2;
        y2 = toRank         * squareSize + squareSize / 2;
      } else {
        x1 = fromFile * squareSize + squareSize / 2;
        y1 = (7 - fromRank) * squareSize + squareSize / 2;
        x2 = toFile   * squareSize + squareSize / 2;
        y2 = (7 - toRank)   * squareSize + squareSize / 2;
      }

      drawArrow(x1, y1, x2, y2, arrowStyles[i]);
    }
  }

  /**
   * Format a score object into display text and tone ('pos' | 'neg' | 'neutral').
   */
  function formatScoreMeta(score) {
    if (!score) return { text: '0.0', tone: 'neutral' };
    if (score.type === 'mate') {
      return {
        text: `M${Math.abs(score.value)}`,
        tone: score.value > 0 ? 'pos' : 'neg',
      };
    }
    const pawns = score.value / 100;
    const text = (pawns >= 0 ? '+' : '') + pawns.toFixed(1);
    let tone = 'neutral';
    if (score.value > 30) tone = 'pos';
    else if (score.value < -30) tone = 'neg';
    return { text, tone };
  }

  /**
   * Update the Best Move hero card in the footer.
   */
  function setBestMoveSummary(shadowRoot, { evalText, moveText, depthText, tone }) {
    const evalEl = shadowRoot.getElementById('ca-best-eval');
    const moveEl = shadowRoot.getElementById('ca-best-move-value');
    const depthEl = shadowRoot.getElementById('ca-best-depth');
    if (evalEl) {
      evalEl.textContent = evalText;
      evalEl.classList.remove('ca-score-pos', 'ca-score-neg');
      if (tone === 'pos') evalEl.classList.add('ca-score-pos');
      else if (tone === 'neg') evalEl.classList.add('ca-score-neg');
    }
    if (moveEl) moveEl.textContent = moveText;
    if (depthEl && depthText !== undefined) depthEl.textContent = depthText;
  }

  /**
   * Show a single status/placeholder message inside #ca-pv-lines safely.
   */
  function showPVMessage(shadowRoot, text) {
    const pvContainer = shadowRoot.getElementById('ca-pv-lines');
    if (!pvContainer) return;
    pvContainer.textContent = '';
    const msgEl = document.createElement('div');
    msgEl.className = 'ca-pv-line ca-pv-loading';
    msgEl.textContent = text;
    pvContainer.appendChild(msgEl);
  }

  function showTerminalAnalysisCard(shadowRoot, completion) {
    const pvContainer = shadowRoot.getElementById('ca-pv-lines');
    if (!pvContainer) return;
    pvContainer.textContent = '';

    const card = document.createElement('div');
    card.className = 'ca-terminal-card';
    card.id = 'ca-terminal-card';

    const msg = document.createElement('div');
    if (gameMoves.length > 0) {
      msg.textContent = `${completion.label || 'Game Over'}. Terminal position — step backward or scan to analyze earlier moves (${gameMoves.length} plies captured).`;
    } else {
      msg.textContent = `${completion.label || 'Game Over'}. Host move history could not be automatically extracted; paste PGN to analyze move-by-move.`;
    }
    card.appendChild(msg);

    const actions = document.createElement('div');
    actions.className = 'ca-training-actions';

    if (gameMoves.length > 0) {
      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'ca-mini-action ca-active';
      prevBtn.dataset.termAction = 'prev-move';
      prevBtn.textContent = '◀ Prev Move';
      actions.appendChild(prevBtn);

      if (!getSettings().advancedAnalysis) {
        const revBtn = document.createElement('button');
        revBtn.type = 'button';
        revBtn.className = 'ca-mini-action';
        revBtn.dataset.termAction = 'open-analysis';
        revBtn.textContent = 'Open Analysis';
        actions.appendChild(revBtn);
      }

      const scanBtn = document.createElement('button');
      scanBtn.type = 'button';
      scanBtn.className = 'ca-mini-action';
      scanBtn.dataset.termAction = 'scan-game';
      scanBtn.textContent = gameScanActive ? `Scanning (${gameScanQueue.length})…` : 'Scan Game';
      actions.appendChild(scanBtn);
    } else {
      const impBtn = document.createElement('button');
      impBtn.type = 'button';
      impBtn.className = 'ca-mini-action ca-active';
      impBtn.dataset.termAction = 'import-pgn';
      impBtn.textContent = 'Import PGN / FEN';
      actions.appendChild(impBtn);
    }

    card.appendChild(actions);
    pvContainer.appendChild(card);
  }

  /**
   * Update the PV lines display in the footer.
   */
  function formatMoveLabel(fen, uciMove) {
    const api = chessApi();
    if (api && fen && uciMove) {
      return api.moveToSAN(fen, uciMove) || uciMove;
    }
    return uciMove || '—';
  }

  function updatePVLines(shadowRoot, lines, fen = lastFEN) {
    const pvContainer = shadowRoot.getElementById('ca-pv-lines');
    if (!pvContainer) return;

    const settings = getSettings();
    const rankColors = getArrowPalette(settings);
    const api = chessApi();
    const isSuggest = !!settings.suggestionMode && currentSuggestions && Array.isArray(currentSuggestions.candidates);
    const quizLocked = isSuggest && !!settings.suggestionQuizMode && !currentQuizState.revealed;

    pvContainer.textContent = '';

    if (quizLocked) {
      setBestMoveSummary(shadowRoot, {
        evalText: '?',
        moveText: 'Quiz: Pick Best',
        depthText: lines?.[0]?.depth != null ? `D${lines[0].depth}` : `D${analysisDepth}`,
        tone: 'neutral',
      });
      const qMsg = document.createElement('div');
      qMsg.className = 'ca-pv-line ca-pv-loading';
      qMsg.textContent = 'Quiz active — pick the strongest candidate below';
      pvContainer.appendChild(qMsg);
      return;
    }

    if (lines && lines.length > 0) {
      const top = lines[0];
      const topMeta = formatScoreMeta(top.score);
      const rawTopMove = (top.pv && top.pv[0]) ? top.pv[0] : '—';
      const topMove = rawTopMove !== '—' ? formatMoveLabel(fen, rawTopMove) : '—';
      const topDepth = top.depth != null ? `D${top.depth}` : `D${analysisDepth}`;
      setBestMoveSummary(shadowRoot, {
        evalText: topMeta.text,
        moveText: topMove,
        depthText: topDepth,
        tone: topMeta.tone,
      });
    }

    const maxShow = Math.min(lines.length, 5);
    for (let i = 0; i < maxShow; i++) {
      const line = lines[i];
      const pvEl = document.createElement('div');
      pvEl.className = 'ca-pv-line';
      if (isSuggest) {
        pvEl.classList.add('ca-pv-selectable');
        pvEl.dataset.candidateIdx = String(i);
        if (i === selectedSuggestionIdx) pvEl.classList.add('ca-pv-selected');
      }

      const scoreMeta = formatScoreMeta(line.score);
      let scoreClass = 'ca-pv-score';
      if (scoreMeta.tone === 'pos') scoreClass += ' ca-score-pos';
      else if (scoreMeta.tone === 'neg') scoreClass += ' ca-score-neg';

      const rawMoves = (line.pv || []).slice(0, 5);
      const movesText = (api && fen) ? api.pvToSAN(fen, rawMoves).join(' ') : rawMoves.join(' ');

      const rankSpan = document.createElement('span');
      rankSpan.className = 'ca-pv-rank';
      rankSpan.style.color = i === 0 ? 'var(--glint)' : (rankColors[i] || 'var(--quiet)');
      rankSpan.textContent = String(i + 1);

      const scoreSpan = document.createElement('span');
      scoreSpan.className = scoreClass;
      scoreSpan.textContent = scoreMeta.text;

      const movesSpan = document.createElement('span');
      movesSpan.className = 'ca-pv-moves';
      movesSpan.textContent = movesText;

      pvEl.appendChild(rankSpan);
      pvEl.appendChild(scoreSpan);
      pvEl.appendChild(movesSpan);

      if (isSuggest && currentSuggestions.candidates[i]) {
        const cand = currentSuggestions.candidates[i];
        const tag = document.createElement('span');
        tag.className = 'ca-pv-tag';
        if (cand.tone === 'best') tag.classList.add('ca-tag-best');
        else if (cand.tone === 'warn') tag.classList.add('ca-tag-warn');
        else if (cand.tone === 'blunder') tag.classList.add('ca-tag-blunder');
        tag.textContent = cand.tag;
        pvEl.appendChild(tag);
      }

      pvContainer.appendChild(pvEl);
    }
  }

  // ===========================================================================
  // MILESTONE 11.3.4 — Chessio Neural Engine UI & Isolated Pipeline
  // ===========================================================================

  function syncNeuralDrawerSummary(shadowRoot) {
    if (!shadowRoot) return;
    const nApi = neuralApi();
    const settings = getSettings();
    const modelKey = settings.neuralModelVersion === 'v1' ? 'v1' : 'v2c';
    const spec = nApi && typeof nApi.getModelSpec === 'function' ? nApi.getModelSpec(modelKey) : null;
    shadowRoot.querySelectorAll('[data-setting-neural-model]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.settingNeuralModel === modelKey);
    });
    const badgeEl = shadowRoot.getElementById('ca-neural-model-badge');
    shadowRoot.getElementById('ca-neural-budget')?.classList.toggle('ca-hidden', modelKey !== 'v2c');
    shadowRoot.querySelectorAll('[data-neural-time]').forEach(btn => {
      const active = Number(btn.dataset.neuralTime) === (settings.neuralTimeMs || 500);
      btn.classList.toggle('ca-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    const summaryEl = shadowRoot.getElementById('ca-neural-summary');
    if (!nApi) {
      if (badgeEl) badgeEl.textContent = 'Unavailable';
      if (summaryEl) summaryEl.textContent = 'Neural engine service script not loaded.';
      return;
    }
    const st = nApi.getStatus();
    if (badgeEl) {
      badgeEl.textContent = modelKey === 'v2c' ? 'V2-C · CHN2 L384' : 'V1 · CHNN L256 (Rollback)';
    }
    if (summaryEl) {
      if (st.status === 'error' && st.lastError) {
        summaryEl.textContent = `Neural error: ${st.lastError}`;
      } else if (st.ready && st.modelMetadata && st.modelMetadata.modelKey === modelKey) {
        const meta = st.modelMetadata;
        const shortHash = meta.modelHash
          ? `${meta.modelHash.slice(0, 8)}…${meta.modelHash.slice(-6)}`
          : 'verified';
        const mb = meta.fileSizeBytes ? `${(meta.fileSizeBytes / (1024 * 1024)).toFixed(1)} MB` : '';
        if (modelKey === 'v2c') {
          summaryEl.textContent = 'V2-C uses its own model. More time allows deeper search. Elo targets and playing styles do not apply in Neural mode.';
          summaryEl.title = `${meta.modelVersion} (${mb}, sha256: ${shortHash}). Policy ordering off. Static policy and WDL hints.`;
        } else {
          summaryEl.textContent = `Rollback active: ${meta.modelVersion} (${mb}, sha256: ${shortHash}). Fixed D1+Q2 baseline search, isolated cache, offline & independent of Stockfish.`;
        }
      } else if (st.status === 'initializing') {
        summaryEl.textContent = `Loading local ${spec ? spec.modelVersion : modelKey.toUpperCase()} quantized weights in background offscreen worker…`;
      } else {
        summaryEl.textContent = modelKey === 'v2c'
          ? 'Independent offline model. Select thinking time here. For a target Elo, choose Human mode.'
          : 'V1 Rollback: CHNN-v1 (L256, H32x32) fixed D1+Q2 baseline. Switch anytime without losing preferences or caches.';
      }
    }
  }

  function renderNeuralPanel(shadowRoot, stateOrResult) {
    if (!shadowRoot) return;
    const panel = shadowRoot.getElementById('ca-neural-panel');
    if (!panel) return;

    const settings = getSettings();
    const curMode = normalizeEngineMode(settings.engineMode);
    if (curMode !== 'neural' || settings.puzzleMode) {
      panel.classList.add('ca-hidden');
      panel.textContent = '';
      return;
    }

    panel.classList.remove('ca-hidden');
    panel.textContent = '';

    const nApi = neuralApi();
    const filter = getActiveNeuralFilter(settings);
    const st = nApi ? nApi.getStatus() : null;
    const res = stateOrResult || lastNeuralResult || null;
    const activeModelKey = (res && res.modelKey) || filter.modelKey || 'v2c';
    const isV2C = activeModelKey === 'v2c';

    const head = document.createElement('div');
    head.className = 'ca-neural-head';

    const brand = document.createElement('span');
    brand.className = 'ca-neural-brand';
    brand.textContent = isV2C ? 'Chessio Neural V2-C' : 'Chessio Neural V1';

    const verPill = document.createElement('span');
    verPill.className = 'ca-neural-meta-pill';
    verPill.id = 'ca-neural-version';
    verPill.textContent = (res && res.modelVersion) || filter.modelVersion || (st && st.modelVersion) || 'CHN2-v2-L384-H64x64-G26-P48-i8';

    const depthPill = document.createElement('span');
    depthPill.className = 'ca-neural-meta-pill';
    depthPill.id = 'ca-neural-depth';
    if (res && res.terminal) {
      depthPill.textContent = res.terminalReason === 'checkmate' ? 'MATE' : 'DRAW';
    } else if (res && res.depthLabel) {
      depthPill.textContent = res.depthLabel;
    } else {
      depthPill.textContent = isV2C ? 'D12 max' : 'D1+Q2';
    }

    head.appendChild(brand);
    head.appendChild(verPill);
    head.appendChild(depthPill);
    if (isV2C) {
      const cfgPill = document.createElement('span');
      cfgPill.className = 'ca-neural-meta-pill';
      cfgPill.id = 'ca-neural-config-pill';
      cfgPill.textContent = `${res?.searchConfig?.maxTimeMs || filter.maxTimeMs}ms · PO:OFF`;
      cfgPill.title = 'V2-C search budget · Policy ordering off';
      head.appendChild(cfgPill);
    }
    panel.appendChild(head);

    if (res && res.error) {
      const errBox = document.createElement('div');
      errBox.className = 'ca-neural-error';
      errBox.id = 'ca-neural-error-msg';
      errBox.textContent = `${res.error}${res.code ? ` (${res.code})` : ''}`;

      const retryRow = document.createElement('div');
      retryRow.className = 'ca-training-actions';
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'ca-mini-action ca-active';
      retryBtn.id = 'ca-neural-retry-btn';
      retryBtn.dataset.neuralAction = 'retry';
      retryBtn.textContent = 'Retry Neural';
      retryRow.appendChild(retryBtn);

      panel.appendChild(errBox);
      panel.appendChild(retryRow);
      return;
    }

    if (!res || res.loading || res.analyzing) {
      const info = document.createElement('div');
      info.className = 'ca-neural-status-line';
      info.id = 'ca-neural-status-line';
      info.textContent = (res && res.loading)
        ? `Initializing offline ${isV2C ? 'CHN2 V2-C' : 'CHNN V1'} weights & verifying SHA-256…`
        : ((res && res.analyzing)
            ? `Evaluating with ${isV2C ? 'V2-C search' : 'V1 D1+Q2 search'}…`
            : 'Ready — click Analyze (▶) or make a move.');
      panel.appendChild(info);
      return;
    }

    const wPct = res.wdlWhitePct || { win: 0, draw: 100, loss: 0 };
    const wdlBar = document.createElement('div');
    wdlBar.className = 'ca-neural-wdl-bar';
    wdlBar.title = `Model WDL estimate (not engine verdict) — White W ${wPct.win.toFixed(1)}% · D ${wPct.draw.toFixed(1)}% · L ${wPct.loss.toFixed(1)}%`;

    const segW = document.createElement('div');
    segW.className = 'ca-neural-wdl-seg ca-wdl-win';
    segW.style.width = `${Math.max(0, Math.min(100, wPct.win))}%`;
    const segD = document.createElement('div');
    segD.className = 'ca-neural-wdl-seg ca-wdl-draw';
    segD.style.width = `${Math.max(0, Math.min(100, wPct.draw))}%`;
    const segL = document.createElement('div');
    segL.className = 'ca-neural-wdl-seg ca-wdl-loss';
    segL.style.width = `${Math.max(0, Math.min(100, wPct.loss))}%`;
    wdlBar.appendChild(segW);
    wdlBar.appendChild(segD);
    wdlBar.appendChild(segL);
    panel.appendChild(wdlBar);

    const wdlTextRow = document.createElement('div');
    wdlTextRow.className = 'ca-neural-readout-row';
    wdlTextRow.id = 'ca-neural-wdl-readout';

    const whiteWdlSpan = document.createElement('span');
    whiteWdlSpan.textContent = `White W ${wPct.win.toFixed(0)}% · D ${wPct.draw.toFixed(0)}% · L ${wPct.loss.toFixed(0)}%`;

    const stmWinPct = Math.round((res.winProbStm ?? 0.5) * 100);
    const stmTurnLbl = res.sideToMove === 'black' ? 'Black' : 'White';
    const stmSpan = document.createElement('span');
    stmSpan.textContent = `STM (${stmTurnLbl}) Win ${stmWinPct}%`;

    wdlTextRow.appendChild(whiteWdlSpan);
    wdlTextRow.appendChild(stmSpan);
    panel.appendChild(wdlTextRow);

    const cpRow = document.createElement('div');
    cpRow.className = 'ca-neural-readout-row ca-neural-sub';
    cpRow.id = 'ca-neural-eval-meta';

    const whiteCpText = res.whiteScore && res.whiteScore.type === 'mate'
      ? (res.whiteScore.value === 0 ? '#' : `M${res.whiteScore.value}`)
      : `${res.evaluationWhiteCp >= 0 ? '+' : ''}${(res.evaluationWhiteCp / 100).toFixed(2)}`;
    const stmCpText = `${res.evaluationStmCp >= 0 ? '+' : ''}${(res.evaluationStmCp / 100).toFixed(2)}`;

    const evalSpan = document.createElement('span');
    evalSpan.textContent = `Eval: White ${whiteCpText} · STM ${stmCpText}`;

    const statsSpan = document.createElement('span');
    const npsTxt = res.nps ? ` · ${Math.round(res.nps / 1000)}kn/s` : '';
    statsSpan.textContent = `${res.nodes || 0} nodes · ${Math.round(res.elapsedMs || 0)}ms${npsTxt}`;

    cpRow.appendChild(evalSpan);
    cpRow.appendChild(statsSpan);
    panel.appendChild(cpRow);

    if (Array.isArray(res.policyHints) && res.policyHints.length > 0 && !res.terminal) {
      const polRow = document.createElement('div');
      polRow.className = 'ca-neural-policy-row';
      polRow.id = 'ca-neural-policy-hints';
      polRow.title = 'Static root legal-move policy head hints (display only; live search move ordering uses PolicyOrdering OFF)';

      const lbl = document.createElement('span');
      lbl.className = 'ca-neural-policy-lbl';
      lbl.textContent = 'Policy Hints';
      polRow.appendChild(lbl);

      for (const h of res.policyHints.slice(0, 4)) {
        const chip = document.createElement('span');
        chip.className = 'ca-neural-policy-chip';
        chip.dataset.policyUci = h.uci;
        chip.textContent = `${h.san} ${Math.round(h.probPct != null ? h.probPct : (h.prob || 0) * 100)}%`;
        polRow.appendChild(chip);
      }
      panel.appendChild(polRow);
    }
  }

  function updateNeuralPVLines(shadowRoot, neuralRes, displayLinesOverride = null) {
    const pvContainer = shadowRoot.getElementById('ca-pv-lines');
    if (!pvContainer) return;

    const settings = getSettings();
    const rankColors = getArrowPalette(settings);
    const api = chessApi();
    const anApi = analysisApi();
    const isSuggest = !!settings.suggestionMode && currentSuggestions && (anApi ? anApi.isNeuralSource(currentSuggestions.engineSource) : currentSuggestions.engineSource?.startsWith('chessio-neural')) && Array.isArray(currentSuggestions.candidates);
    const quizLocked = isSuggest && !!settings.suggestionQuizMode && !currentQuizState.revealed;
    pvContainer.textContent = '';

    if (quizLocked) {
      setBestMoveSummary(shadowRoot, {
        evalText: '?',
        moveText: 'Quiz: Pick Best',
        depthText: neuralRes?.depthLabel || (settings.neuralModelVersion === 'v1' ? 'D1+Q2' : 'V2-C'),
        tone: 'neutral',
      });
      const qMsg = document.createElement('div');
      qMsg.className = 'ca-pv-line ca-pv-loading';
      qMsg.textContent = 'Quiz active — pick the strongest Neural candidate below';
      pvContainer.appendChild(qMsg);
      return;
    }

    const ranked = (neuralRes && Array.isArray(neuralRes.rankedMoves)) ? neuralRes.rankedMoves : [];
    const maxShow = Math.min(ranked.length, settings.multiPV || 3, 5);
    if (maxShow === 0) {
      showPVMessage(shadowRoot, 'No candidate moves available.');
      return;
    }

    if (isSuggest && ranked[0]) {
      const topMeta = formatScoreMeta(ranked[0].whiteScore);
      setBestMoveSummary(shadowRoot, {
        evalText: topMeta.text,
        moveText: ranked[0].san || ranked[0].uci || '—',
        depthText: neuralRes.depthLabel || 'D1+Q2',
        tone: topMeta.tone,
      });
    }

    for (let i = 0; i < maxShow; i++) {
      const mv = ranked[i];
      const pvEl = document.createElement('div');
      pvEl.className = 'ca-pv-line';
      if (isSuggest) {
        pvEl.classList.add('ca-pv-selectable');
        pvEl.dataset.candidateIdx = String(i);
        if (i === selectedSuggestionIdx) pvEl.classList.add('ca-pv-selected');
      }

      const scoreMeta = formatScoreMeta(mv.whiteScore);
      let scoreClass = 'ca-pv-score';
      if (scoreMeta.tone === 'pos') scoreClass += ' ca-score-pos';
      else if (scoreMeta.tone === 'neg') scoreClass += ' ca-score-neg';

      const rawMoves = (mv.pv || (mv.uci ? [mv.uci] : [])).slice(0, 5);
      const movesText = (api && neuralRes.fen && rawMoves.length > 0)
        ? api.pvToSAN(neuralRes.fen, rawMoves).join(' ')
        : (mv.san || rawMoves.join(' ') || '—');

      const rankSpan = document.createElement('span');
      rankSpan.className = 'ca-pv-rank';
      rankSpan.style.color = i === 0 ? 'var(--glint)' : (rankColors[i] || 'var(--quiet)');
      rankSpan.textContent = String(i + 1);

      const scoreSpan = document.createElement('span');
      scoreSpan.className = scoreClass;
      scoreSpan.textContent = scoreMeta.text;

      const movesSpan = document.createElement('span');
      movesSpan.className = 'ca-pv-moves';
      movesSpan.textContent = movesText;

      const wdlTag = document.createElement('span');
      wdlTag.className = 'ca-pv-tag';
      wdlTag.textContent = `W${Math.round(mv.wdlStmPct ? mv.wdlStmPct.win : (mv.winProbStm || 0) * 100)}%`;
      wdlTag.title = `Side-to-move Win ${(mv.wdlStmPct ? mv.wdlStmPct.win : 0).toFixed(1)}% / Draw ${(mv.wdlStmPct ? mv.wdlStmPct.draw : 0).toFixed(1)}% / Loss ${(mv.wdlStmPct ? mv.wdlStmPct.loss : 0).toFixed(1)}%`;

      pvEl.appendChild(rankSpan);
      pvEl.appendChild(scoreSpan);
      pvEl.appendChild(movesSpan);
      pvEl.appendChild(wdlTag);

      if (isSuggest && currentSuggestions.candidates[i]) {
        const cand = currentSuggestions.candidates[i];
        const tag = document.createElement('span');
        tag.className = 'ca-pv-tag';
        if (cand.tone === 'best') tag.classList.add('ca-tag-best');
        else if (cand.tone === 'warn') tag.classList.add('ca-tag-warn');
        else if (cand.tone === 'blunder') tag.classList.add('ca-tag-blunder');
        tag.textContent = cand.tag;
        pvEl.appendChild(tag);
      }

      pvContainer.appendChild(pvEl);
    }
    void displayLinesOverride;
  }

  function handleNeuralAnalysisPayload(neuralRes, settings, fromCache = false) {
    const ui = window.__chessAssistantUI;
    if (!ui || !neuralRes) return;
    if (normalizeEngineMode(settings.engineMode) !== 'neural') return;

    const currentFen = neuralRes.fen || getActiveAnalysisFEN() || lastFEN;
    const boardOrientation = resolveBoardOrientation();
    const bestLabelEl = ui.shadowRoot ? ui.shadowRoot.getElementById('ca-best-label') : null;
    if (bestLabelEl) {
      bestLabelEl.textContent = settings.puzzleMode ? 'Puzzle' : 'Neural Best';
    }

    const activeFilter = getActiveNeuralFilter(settings);
    const resolvedSource = neuralRes.engineSource || activeFilter.engineSource;
    const enrichedRes = {
      ...neuralRes,
      modelKey: neuralRes.modelKey || activeFilter.modelKey,
      engineSource: resolvedSource,
      source: resolvedSource,
      engineLabel: resolvedSource === 'chessio-neural-v2c' ? 'Chessio Neural V2-C' : 'Chessio Neural V1',
      policyOrdering: false,
      scorePerspective: 'white',
      fen: currentFen,
    };
    lastNeuralResult = enrichedRes;
    lastNeuralFen = currentFen;

    // Store strictly into isolated Neural cache & history (NEVER Stockfish evalCache / lastRawLines)
    if (!fromCache && currentFen) {
      const anApi = analysisApi();
      const nCache = getNeuralCache();
      if (nCache) {
        nCache.set(currentFen, {
          modelKey: enrichedRes.modelKey,
          engineSource: enrichedRes.engineSource,
          modelHash: enrichedRes.modelHash,
          modelVersion: enrichedRes.modelVersion,
          searchDepth: enrichedRes.searchDepth ?? activeFilter.searchDepth,
          maxTimeMs: enrichedRes.searchConfig?.maxTimeMs ?? activeFilter.maxTimeMs ?? 0,
          quiescenceDepth: enrichedRes.quiescenceDepth ?? activeFilter.quiescenceDepth,
          multiPV: settings.multiPV || enrichedRes.rankedMoves?.length || 3,
          nodeLimit: enrichedRes.searchConfig?.nodeLimit ?? activeFilter.nodeLimit,
          policyOrdering: false,
          exactRootRanking: true,
          useAlphaBeta: true,
        }, enrichedRes);
      }
      if (anApi) {
        neuralPositionResults.set(anApi.positionCoreKey(currentFen), enrichedRes);
        while (neuralPositionResults.size > 128) {
          const oldest = neuralPositionResults.keys().next().value;
          neuralPositionResults.delete(oldest);
        }
      }
      const nHist = getNeuralHistory();
      if (nHist) {
        nHist.record(enrichedRes, {
          ply: gameCursor >= 0 ? gameCursor : gameMoves.length,
          fen: currentFen,
          multiPV: settings.multiPV || 3,
        });
      }
    }

    if (enrichedRes.whiteScore) {
      ui.updateEval(enrichedRes.whiteScore);
    }

    if (enrichedRes.terminal) {
      currentSuggestions = null;
      ui.updateArrows([], boardOrientation);
      const isMate = enrichedRes.terminalReason === 'checkmate';
      const isStalemate = enrichedRes.terminalReason === 'stalemate';
      const winnerSide = isMate
        ? (enrichedRes.whiteScore && enrichedRes.whiteScore.winner === 'black' ? 'Black' : 'White')
        : null;
      const statusText = isMate
        ? `Checkmate — ${winnerSide} wins`
        : (isStalemate ? 'Stalemate — Draw' : `Draw (${enrichedRes.terminalReason || 'game over'})`);
      ui.setStatus(`Chessio Neural — ${statusText}`, 'active');
      updateEngineCenterState('ready', `Neural · ${isMate ? 'Checkmate' : 'Draw'}`);
      const liveComp = currentFen ? detectGameCompletion(currentFen) : {};
      showTerminalAnalysisCard(ui.shadowRoot, {
        ...liveComp,
        ended: true,
        reason: enrichedRes.terminalReason,
        label: statusText,
      });
      setBestMoveSummary(ui.shadowRoot, {
        evalText: isMate ? (winnerSide === 'White' ? '+M#' : '-M#') : (isStalemate ? '0.0' : '½'),
        moveText: isMate
          ? `${winnerSide} Wins (${winnerSide === 'White' ? '1-0' : '0-1'})`
          : (isStalemate ? 'Stalemate (½-½)' : 'Draw (½-½)'),
        depthText: isMate ? 'MATE' : 'DRAW',
        tone: isMate ? (winnerSide === 'White' ? 'pos' : 'neg') : 'neutral',
      });
      renderNeuralPanel(ui.shadowRoot, enrichedRes);
      syncNeuralDrawerSummary(ui.shadowRoot);
      if (suggestionsApi()) refreshSuggestionView(ui.shadowRoot, currentFen);
      refreshAnalysisPanel(ui.shadowRoot);
      return;
    }

    const validLines = (enrichedRes.lines || []).filter(
      (l) => l && l.pv && l.pv[0] && (!currentFen || isMoveLegalForFEN(currentFen, l.pv[0]))
    );
    const bestLegal = enrichedRes.bestMove && (!currentFen || isMoveLegalForFEN(currentFen, enrichedRes.bestMove));
    if (!bestLegal && validLines.length === 0) {
      console.warn('[Chessio] Rejected illegal/stale Neural bestMove:', enrichedRes.bestMove, 'for FEN:', currentFen);
      return;
    }

    const topMeta = formatScoreMeta(enrichedRes.whiteScore);
    const bestSan = enrichedRes.bestMoveSan || formatMoveLabel(currentFen, enrichedRes.bestMove || validLines[0].pv[0]);
    queueLocalMove(currentFen, bestLegal ? enrichedRes.bestMove : validLines[0].pv[0], 'neural');
    const depthLabel = enrichedRes.depthLabel || 'D1+Q2';

    setBestMoveSummary(ui.shadowRoot, {
      evalText: topMeta.text,
      moveText: bestSan,
      depthText: depthLabel,
      tone: topMeta.tone,
    });
    if (suggestionsApi()) {
      refreshSuggestionView(ui.shadowRoot, currentFen);
    } else {
      ui.updateArrows(validLines, boardOrientation);
      updateNeuralPVLines(ui.shadowRoot, enrichedRes);
    }
    renderNeuralPanel(ui.shadowRoot, enrichedRes);
    syncNeuralDrawerSummary(ui.shadowRoot);
    refreshThreatDetection(ui.shadowRoot, currentFen);
    refreshAnalysisPanel(ui.shadowRoot);

    const wPct = enrichedRes.wdlWhitePct || { win: 0, draw: 100, loss: 0 };
    updateEngineCenterState('ready', `${fromCache ? 'Cached ' : ''}Neural ${depthLabel} · ${bestSan}`);
    ui.setStatus(
      `${fromCache ? 'Cached ' : ''}Chessio Neural (${depthLabel}) — ${bestSan} · White W ${Math.round(wPct.win)}% / D ${Math.round(wPct.draw)}% / L ${Math.round(wPct.loss)}%`,
      'active'
    );
    if (!fromCache) soundApi.playCue('result');
  }

  function analyzeNeuralPosition(fen, settings, ctx = {}) {
    const ui = window.__chessAssistantUI;
    const nApi = neuralApi();
    if (!ui || !nApi || !fen) return;

    const { forceRun, forceFresh, isReviewContext, playerColor, boardOrientation, fromScan } = ctx;
    const multiPV = settings.multiPV || 3;
    const autoAnalysis = settings.autoAnalysis !== false;

    const bestLabelEl = ui.shadowRoot ? ui.shadowRoot.getElementById('ca-best-label') : null;
    if (bestLabelEl) {
      bestLabelEl.textContent = settings.puzzleMode ? 'Puzzle' : 'Neural Best';
    }

    lastEffectiveColor = playerColor;
    lastEffectiveOrientation = boardOrientation;

    ui.updateBoard(fen, boardOrientation);
    refreshThreatDetection(ui.shadowRoot, fen);
    refreshSuggestionView(ui.shadowRoot, fen);
    refreshAnalysisPanel(ui.shadowRoot);
    refreshCoachPanel(ui.shadowRoot);

    if (!fromScan && gameScanActive) {
      gameScanActive = false;
      gameScanQueue = [];
      gameScanReqId = null;
      refreshAnalysisPanel(ui.shadowRoot);
    }

    clearTimeout(analysisWatchdog);
    activeRequestId++;
    const token = ++neuralAnalyzeToken;

    const sideToMove = fen.split(' ')[1] === 'b' ? 'black' : 'white';
    const isMyTurn = sideToMove === playerColor;

    if (!isReviewContext && myMovesOnly && !isMyTurn && !forceRun) {
      nApi.stop();
      lastNeuralResult = null;
      lastNeuralFen = null;
      ui.updateArrows([], boardOrientation);
      ui.updatePVLines([], fen);
      renderNeuralPanel(ui.shadowRoot, null);
      ui.setStatus(
        `Waiting (${sideToMove === 'white' ? 'White' : 'Black'} turn · You: ${playerColor === 'white' ? 'White' : 'Black'}) · Chessio Neural`,
        'idle'
      );
      updateEngineCenterState('ready', 'Opponent turn · Neural');
      showPVMessage(ui.shadowRoot, 'Opponent to move…');
      setBestMoveSummary(ui.shadowRoot, { evalText: '—', moveText: 'Opponent turn', depthText: 'WAIT', tone: 'neutral' });
      return;
    }

    const activeFilter = getActiveNeuralFilter(settings);
    const activeBrand = activeFilter.modelKey === 'v2c' ? 'Chessio Neural V2-C' : 'Chessio Neural V1';
    const waitingDepthTag = activeFilter.modelKey === 'v2c' ? activeFilter.maxTimeMs + 'ms' : 'D1+Q2';

    if (!autoAnalysis && !forceRun) {
      nApi.stop();
      lastNeuralResult = null;
      lastNeuralFen = null;
      ui.updateArrows([], boardOrientation);
      ui.updatePVLines([], fen);
      renderNeuralPanel(ui.shadowRoot, null);
      ui.setStatus(`Paused (Manual) · ${activeBrand}`, 'paused');
      updateEngineCenterState('paused', activeFilter.modelKey === 'v2c' ? 'Neural V2-C' : 'Neural V1');
      showPVMessage(ui.shadowRoot, 'Manual mode — click Analyze (▶)');
      setBestMoveSummary(ui.shadowRoot, { evalText: '—', moveText: 'Paused', depthText: waitingDepthTag, tone: 'neutral' });
      return;
    }

    // Check isolated Neural cache first (matching exact position, model hash, and search config)
    const nCache = getNeuralCache();
    if (nCache && !forceFresh) {
      const hit = nCache.lookup(fen, activeFilter);
      if (hit && hit.result) {
        nApi.stop();
        handleNeuralAnalysisPayload({ ...hit.result, fen }, settings, true);
        return;
      }
    }

    const needsInit = !nApi.isReady() || nApi.getModelKey() !== activeFilter.modelKey;
    ui.updateArrows([], boardOrientation);
    ui.setStatus(
      needsInit ? `Loading ${activeBrand} model…` : `${activeBrand} evaluating · MPV ${multiPV}`,
      'active'
    );
    updateEngineCenterState('analyzing', needsInit ? `Neural ${activeFilter.modelKey.toUpperCase()} · Init` : `Neural · ${waitingDepthTag}`);
    showPVMessage(ui.shadowRoot, needsInit ? `Loading ${activeFilter.modelKey.toUpperCase()} model weights…` : `Evaluating with ${activeBrand}…`);
    setBestMoveSummary(ui.shadowRoot, {
      evalText: '…',
      moveText: needsInit ? 'Loading Neural…' : 'Thinking…',
      depthText: waitingDepthTag,
      tone: 'neutral',
    });
    renderNeuralPanel(ui.shadowRoot, { loading: needsInit, analyzing: !needsInit, fen, modelKey: activeFilter.modelKey });

    const reqOpts = { modelVersion: activeFilter.modelKey, multiPV, policyOrdering: false };
    if (activeFilter.modelKey === 'v2c') reqOpts.maxTimeMs = activeFilter.maxTimeMs;
    const reqPromise = forceRun
      ? nApi.analyze(fen, reqOpts)
      : nApi.analyzeDebounced(fen, { ...reqOpts, debounceMs: 120 });

    reqPromise.then(
      (neuralRes) => {
        if (token !== neuralAnalyzeToken) return;
        const latestSettings = getSettings();
        if (normalizeEngineMode(latestSettings.engineMode) !== 'neural') return;
        if (latestSettings.puzzleMode && puzzleSession) return;
        const targetFen = getActiveAnalysisFEN() || lastFEN;
        if (targetFen && fenPositionKey(neuralRes.fen) !== fenPositionKey(targetFen)) return;
        handleNeuralAnalysisPayload(neuralRes, latestSettings);
      },
      (err) => {
        if (token !== neuralAnalyzeToken) return;
        const latestSettings = getSettings();
        if (normalizeEngineMode(latestSettings.engineMode) !== 'neural') return;
        if (err && (
          err.aborted ||
          err.code === 'SUPERSEDED' ||
          err.code === 'STOPPED' ||
          err.code === 'ABORTED' ||
          err.code === 'RESTARTED' ||
          err.code === 'DISPOSED' ||
          err.code === 'CANCELLED'
        )) {
          return;
        }
        const msg = (err && err.message) || 'Neural inference failed';
        updateEngineCenterState('error', msg);
        ui.setStatus(`Neural error: ${msg}`, 'error');
        setBestMoveSummary(ui.shadowRoot, { evalText: '!', moveText: 'Neural Error', depthText: 'ERR', tone: 'neg' });
        showPVMessage(ui.shadowRoot, msg);
        renderNeuralPanel(ui.shadowRoot, { error: msg, code: (err && err.code) || 'NEURAL_ERROR' });
        syncNeuralDrawerSummary(ui.shadowRoot);
      }
    );
  }

  // ===========================================================================
  // MILESTONE 5 — Suggestion Mode & Threat Detection Rendering
  // ===========================================================================

  function getVisibleThreats(report, settings) {
    if (!report || !Array.isArray(report.threats)) return [];
    const ov = (settings && settings.threatOverlays) || {
      checksAndMates: true,
      hanging: true,
      tactics: true,
      attacked: true,
    };
    return report.threats.filter((t) => {
      if (!t || t.validated === false) return false;
      if (t.type === 'check' || t.type === 'checkmate' || t.type === 'mate_threat') {
        return ov.checksAndMates !== false;
      }
      if (t.type === 'hanging_piece') {
        return ov.hanging !== false;
      }
      if (t.type === 'attacked_piece') {
        return ov.attacked !== false;
      }
      return ov.tactics !== false;
    });
  }

  function applyBoardHighlights(shadowRoot) {
    const boardEl = shadowRoot ? shadowRoot.getElementById('ca-board') : null;
    if (!boardEl) return;

    const settings = getSettings();
    const squares = boardEl.querySelectorAll('.ca-square');
    squares.forEach((sqEl) => {
      sqEl.classList.remove(
        'ca-sq-cand-from',
        'ca-sq-cand-to',
        'ca-sq-threat-critical',
        'ca-sq-threat-high',
        'ca-sq-threat-medium',
        'ca-sq-threat-low',
        'ca-sq-puzzle-selected',
        'ca-sq-var-selected',
        'ca-sq-blind-correct',
        'ca-sq-blind-miss'
      );
      sqEl.title = '';
      const oldPip = sqEl.querySelector('.ca-threat-pip');
      if (oldPip) oldPip.remove();
    });

    // 1) Candidate highlight in Suggestion Mode
    const quizLocked = !!settings.suggestionQuizMode && !currentQuizState.revealed;
    if (settings.suggestionMode && !quizLocked && currentSuggestions && currentSuggestions.candidates.length > 0) {
      const idx = Math.min(selectedSuggestionIdx, currentSuggestions.candidates.length - 1);
      const uci = currentSuggestions.candidates[idx]?.uci;
      if (uci && uci.length >= 4) {
        const fromSq = uci.slice(0, 2);
        const toSq = uci.slice(2, 4);
        const fromEl = boardEl.querySelector(`[data-sq="${fromSq}"]`);
        const toEl = boardEl.querySelector(`[data-sq="${toSq}"]`);
        if (fromEl) fromEl.classList.add('ca-sq-cand-from');
        if (toEl) toEl.classList.add('ca-sq-cand-to');
      }
    }

    // 2) Threat Detection square highlights & tooltips
    if (settings.threatDetection && currentThreatReport && currentThreatReport.valid) {
      const sevOrder = { critical: 4, high: 3, medium: 2, low: 1 };
      const visibleThreats = getVisibleThreats(currentThreatReport, settings);
      const perSquare = {};

      const markSq = (sqName, t) => {
        if (!sqName) return;
        const prev = perSquare[sqName];
        if (!prev || (sevOrder[t.severity] || 0) > (sevOrder[prev.severity] || 0)) {
          perSquare[sqName] = t;
        }
      };

      for (const t of visibleThreats) {
        if (t.id === selectedThreatId && Array.isArray(t.squares)) {
          for (const s of t.squares) markSq(s, t);
        } else {
          markSq(t.targetSquare, t);
          if (t.type === 'fork' || t.type === 'pin' || t.type === 'skewer' || t.type === 'discovered_attack') {
            if (Array.isArray(t.squares)) {
              for (const s of t.squares) markSq(s, t);
            }
          }
        }
      }

      for (const sqName of Object.keys(perSquare)) {
        const t = perSquare[sqName];
        const sqEl = boardEl.querySelector(`[data-sq="${sqName}"]`);
        if (!sqEl) continue;
        sqEl.classList.add(`ca-sq-threat-${t.severity || 'medium'}`);
        sqEl.title = `${t.categoryLabel}: ${t.explanation}`;
        const pip = document.createElement('span');
        pip.className = `ca-threat-pip ca-sev-${t.severity || 'medium'}`;
        sqEl.appendChild(pip);
      }
    }

    // 3) Milestone 6 & 7: Puzzle / Variation source square selection & Blind Drill highlight
    if (settings.puzzleMode && puzzleSelectedSq) {
      const pEl = boardEl.querySelector(`[data-sq="${puzzleSelectedSq}"]`);
      if (pEl) pEl.classList.add('ca-sq-puzzle-selected');
    } else if (settings.advancedAnalysis && varSelectedSq) {
      const vEl = boardEl.querySelector(`[data-sq="${varSelectedSq}"]`);
      if (vEl) vEl.classList.add('ca-sq-var-selected');
    }
    if (settings.blindMode && blindLastResult) {
      if (blindLastResult.targetSq) {
        const tEl = boardEl.querySelector(`[data-sq="${blindLastResult.targetSq}"]`);
        if (tEl) tEl.classList.add('ca-sq-blind-correct');
      }
      if (!blindLastResult.correct && blindLastResult.clickedSq) {
        const mEl = boardEl.querySelector(`[data-sq="${blindLastResult.clickedSq}"]`);
        if (mEl) mEl.classList.add('ca-sq-blind-miss');
      }
    }
  }

  function refreshThreatDetection(shadowRoot, fen = (lastFEN || lastAnalyzedFEN)) {
    if (!shadowRoot) return;
    const settings = getSettings();
    const panel = shadowRoot.getElementById('ca-threat-panel');
    const countEl = shadowRoot.getElementById('ca-threats-count');
    const tApi = threatsApi();

    if (!settings.threatDetection || !tApi || !fen) {
      currentThreatReport = null;
      selectedThreatId = null;
      if (panel) {
        panel.classList.add('ca-hidden');
        panel.textContent = '';
      }
      if (countEl) countEl.classList.add('ca-hidden');
      applyBoardHighlights(shadowRoot);
      return;
    }

    currentThreatReport = tApi.analyzePosition(fen);
    const visibleThreats = getVisibleThreats(currentThreatReport, settings);

    if (countEl) {
      countEl.textContent = String(visibleThreats.length);
      countEl.classList.toggle('ca-hidden', visibleThreats.length === 0);
    }

    if (!panel) {
      applyBoardHighlights(shadowRoot);
      return;
    }

    panel.classList.remove('ca-hidden');
    panel.textContent = '';

    const sub = document.createElement('div');
    sub.className = 'ca-panel-subhead';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = currentThreatReport.inCheck ? 'Threat Radar (In Check)' : 'Threat Detection';

    const countsWrap = document.createElement('div');
    countsWrap.className = 'ca-threat-counts';
    for (const [sev, label] of [
      ['critical', 'C'],
      ['high', 'H'],
      ['medium', 'M'],
      ['low', 'L'],
    ]) {
      const n = visibleThreats.filter((t) => t.severity === sev).length;
      if (n > 0) {
        const chip = document.createElement('span');
        chip.className = `ca-sev-chip ca-sev-${sev}`;
        chip.textContent = `${n}${label}`;
        countsWrap.appendChild(chip);
      }
    }
    sub.appendChild(titleSpan);
    sub.appendChild(countsWrap);
    panel.appendChild(sub);

    const listEl = document.createElement('div');
    listEl.className = 'ca-threat-list';

    if (visibleThreats.length === 0) {
      const emptyMsg = document.createElement('div');
      emptyMsg.className = 'ca-explain-text';
      emptyMsg.textContent = currentThreatReport.terminal
        ? (currentThreatReport.checkmate ? 'Checkmate — game over.' : 'Stalemate — no legal moves.')
        : 'No active threats matching current overlay filters.';
      listEl.appendChild(emptyMsg);
    } else {
      for (const t of visibleThreats.slice(0, 6)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ca-threat-item';
        btn.dataset.threatId = t.id;
        if (t.id === selectedThreatId) btn.classList.add('ca-selected');

        const badge = document.createElement('span');
        badge.className = `ca-sev-chip ca-sev-${t.severity}`;
        badge.textContent = t.severity.slice(0, 4).toUpperCase();

        const desc = document.createElement('span');
        desc.className = 'ca-threat-desc';
        desc.textContent = `${t.categoryLabel}: ${t.explanation}`;

        btn.appendChild(badge);
        btn.appendChild(desc);
        listEl.appendChild(btn);
      }
    }

    panel.appendChild(listEl);
    applyBoardHighlights(shadowRoot);
  }

  function getArrowsLinesForView() {
    const settings = getSettings();
    const curMode = normalizeEngineMode(settings.engineMode);
    if (curMode === 'neural') {
      const targetFen = getActiveAnalysisFEN() || lastFEN;
      const neuralMatch = lookupActiveNeuralForFen(targetFen, settings);
      const baseNeuralLines = (neuralMatch && Array.isArray(neuralMatch.lines)) ? neuralMatch.lines : [];
      if (baseNeuralLines.length === 0) return [];
      if (!settings.suggestionMode) return baseNeuralLines;
      if (settings.suggestionQuizMode && !currentQuizState.revealed) return [];
      if (currentSuggestions && currentSuggestions.engineSource === 'chessio-neural' && currentSuggestions.candidates.length > 0) {
        const idx = Math.min(selectedSuggestionIdx, currentSuggestions.candidates.length - 1);
        const chosen = currentSuggestions.candidates[idx];
        if (chosen && idx > 0) {
          const altLine = { rank: 1, score: chosen.score, pv: chosen.pvUci, depth: chosen.depth };
          const best = currentSuggestions.candidates[0];
          const bestLine = best ? { rank: 2, score: best.score, pv: best.pvUci, depth: best.depth } : null;
          return bestLine && best.uci !== chosen.uci ? [altLine, bestLine] : [altLine];
        }
      }
      return baseNeuralLines;
    }
    if (!lastLines || lastLines.length === 0) return lastLines;
    if (!settings.suggestionMode) return lastLines;
    if (settings.suggestionQuizMode && !currentQuizState.revealed) return [];
    if (!currentSuggestions || !currentSuggestions.candidates || currentSuggestions.candidates.length === 0) {
      return lastLines;
    }

    const idx = Math.min(selectedSuggestionIdx, currentSuggestions.candidates.length - 1);
    const chosen = currentSuggestions.candidates[idx];
    if (!chosen || idx === 0) return lastLines;

    // Emphasize user-selected alternative candidate + optional reply preview
    const altLine = {
      rank: 1,
      score: chosen.score,
      pv: chosen.pvUci,
      depth: chosen.depth,
    };
    const best = currentSuggestions.candidates[0];
    const bestLine = best ? { rank: 2, score: best.score, pv: best.pvUci, depth: best.depth } : null;
    return bestLine && best.uci !== chosen.uci ? [altLine, bestLine] : [altLine];
  }

  function buildQuizOrder(fen, candidates) {
    if (!candidates || candidates.length === 0) return [];
    const pool = candidates.slice(0, Math.min(4, candidates.length)).map((c) => c.uci);
    // Deterministic rotate/shuffle based on FEN characters so #1 isn't always first button
    let seed = 0;
    for (let i = 0; i < fen.length; i++) seed = (seed * 31 + fen.charCodeAt(i)) >>> 0;
    for (let i = pool.length - 1; i > 0; i--) {
      seed = (1664525 * seed + 1013904223) >>> 0;
      const j = seed % (i + 1);
      const tmp = pool[i];
      pool[i] = pool[j];
      pool[j] = tmp;
    }
    return pool;
  }

  function refreshSuggestionView(shadowRoot, fen = (getActiveAnalysisFEN() || lastFEN || lastAnalyzedFEN)) {
    if (!shadowRoot) return;
    const settings = getSettings();
    const curMode = normalizeEngineMode(settings.engineMode);
    const panel = shadowRoot.getElementById('ca-suggest-panel');
    const sApi = suggestionsApi();

    if (!settings.suggestionMode || !sApi || !fen) {
      currentSuggestions = null;
      if (panel) {
        panel.classList.add('ca-hidden');
        panel.textContent = '';
      }
      if (curMode === 'neural') {
        const nMatch = lookupActiveNeuralForFen(fen, settings);
        if (nMatch && !nMatch.terminal) {
          updateNeuralPVLines(shadowRoot, nMatch);
          updateArrows(shadowRoot, nMatch.lines || [], resolveBoardOrientation());
        }
      } else if (lastLines && lastLines.length > 0) {
        updatePVLines(shadowRoot, lastLines, fen);
        updateArrows(shadowRoot, lastLines, resolveBoardOrientation());
      }
      applyBoardHighlights(shadowRoot);
      return;
    }

    let sourceLines = null;
    let sugOpts = { maxCandidates: 5, engineSource: 'stockfish' };

    if (curMode === 'neural') {
      const nRes = lookupActiveNeuralForFen(fen, settings);
      if (nRes && nRes.terminal) {
        currentSuggestions = null;
        if (panel) {
          panel.classList.add('ca-hidden');
          panel.textContent = '';
        }
        applyBoardHighlights(shadowRoot);
        return;
      }
      if (!nRes || !Array.isArray(nRes.lines) || nRes.lines.length === 0) {
        currentSuggestions = null;
        if (panel) {
          panel.classList.remove('ca-hidden');
          panel.textContent = '';
          const note = document.createElement('div');
          note.className = 'ca-explain-text';
          note.textContent = 'Chessio Neural suggestion view waiting for ranked Neural candidates (will not substitute Stockfish).';
          panel.appendChild(note);
        }
        applyBoardHighlights(shadowRoot);
        return;
      }
      sourceLines = nRes.lines;
      const nFilterNow = getActiveNeuralFilter(settings);
      sugOpts = {
        maxCandidates: 5,
        engineSource: nRes.engineSource || nFilterNow.engineSource,
        modelVersion: nRes.modelVersion,
        modelHash: nRes.modelHash,
        requestId: nRes.requestId,
        policyHints: Array.isArray(nRes.policyHints) ? nRes.policyHints : [],
      };
    } else {
      sourceLines = (curMode === 'human' && lastRawLines && lastRawLines.length > 0)
        ? lastRawLines
        : (lastRawLines || lastLines);
      sugOpts = {
        maxCandidates: 5,
        engineSource: curMode === 'human' ? 'human' : 'stockfish',
      };
    }

    if (!sourceLines || sourceLines.length === 0) {
      currentSuggestions = null;
      if (panel) {
        panel.classList.remove('ca-hidden');
        panel.textContent = '';
        const note = document.createElement('div');
        note.className = 'ca-explain-text';
        note.textContent = 'Suggestion Mode ready — run analysis to inspect candidate lines & explanations.';
        panel.appendChild(note);
      }
      applyBoardHighlights(shadowRoot);
      return;
    }

    currentSuggestions = sApi.buildSuggestions(fen, sourceLines, sugOpts);
    if (!currentSuggestions || !currentSuggestions.valid || currentSuggestions.candidates.length === 0) {
      if (panel) {
        panel.classList.add('ca-hidden');
        panel.textContent = '';
      }
      applyBoardHighlights(shadowRoot);
      return;
    }

    if (selectedSuggestionIdx >= currentSuggestions.candidates.length) {
      selectedSuggestionIdx = 0;
    }

    // Re-render PV lines using Suggestion metadata (or Quiz lock) cleanly per source
    if (curMode === 'neural') {
      const nRes = lookupActiveNeuralForFen(fen, settings);
      updateNeuralPVLines(shadowRoot, nRes);
    } else {
      const displayLinesForPV = curMode === 'human'
        ? currentSuggestions.candidates.map((c) => ({ rank: c.rank, score: c.score, pv: c.pvUci, depth: c.depth }))
        : lastLines;
      updatePVLines(shadowRoot, displayLinesForPV, fen);
    }
    updateArrows(shadowRoot, getArrowsLinesForView(), resolveBoardOrientation());

    if (panel) {
      panel.classList.remove('ca-hidden');
      panel.textContent = '';

      const sub = document.createElement('div');
      sub.className = 'ca-panel-subhead';

      const selectedCand = currentSuggestions.candidates[selectedSuggestionIdx];
      const titleSpan = document.createElement('span');
      const isQuizLocked = !!settings.suggestionQuizMode && !currentQuizState.revealed;
      const srcTagText = curMode === 'neural'
        ? ((currentSuggestions && currentSuggestions.engineLabel) || 'Chessio Neural')
        : (curMode === 'human' ? 'Human' : 'Stockfish');
      titleSpan.textContent = isQuizLocked
        ? `Practice (${srcTagText}) · Find Best Move`
        : `#${selectedCand.rank} ${selectedCand.san} (${selectedCand.evalText} · ${selectedCand.deltaText} · ${srcTagText})`;

      const quizBtn = document.createElement('button');
      quizBtn.type = 'button';
      quizBtn.className = `ca-mini-action${settings.suggestionQuizMode ? ' ca-active' : ''}`;
      quizBtn.id = 'ca-quiz-toggle-btn';
      quizBtn.textContent = settings.suggestionQuizMode ? 'Quiz: On' : 'Quiz';
      quizBtn.title = 'Practice identifying the best candidate before revealing';

      sub.appendChild(titleSpan);
      sub.appendChild(quizBtn);
      panel.appendChild(sub);

      if (isQuizLocked) {
        if (currentQuizState.shuffledUcis.length === 0) {
          currentQuizState.shuffledUcis = buildQuizOrder(fen, currentSuggestions.candidates);
        }
        const optWrap = document.createElement('div');
        optWrap.className = 'ca-quiz-options';
        for (const uci of currentQuizState.shuffledUcis) {
          const cand = currentSuggestions.candidates.find((c) => c.uci === uci);
          if (!cand) continue;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'ca-mini-action';
          btn.dataset.quizGuessUci = cand.uci;
          btn.textContent = cand.san;
          optWrap.appendChild(btn);
        }
        const revBtn = document.createElement('button');
        revBtn.type = 'button';
        revBtn.className = 'ca-mini-action';
        revBtn.id = 'ca-quiz-reveal-btn';
        revBtn.textContent = 'Reveal';
        optWrap.appendChild(revBtn);
        panel.appendChild(optWrap);
      } else {
        if (currentQuizState.guessResult) {
          const qBox = document.createElement('div');
          qBox.className = 'ca-quiz-feedback';
          qBox.textContent = `${currentQuizState.guessResult.verdict} ${currentQuizState.guessResult.feedback}`;
          panel.appendChild(qBox);
        }
        if (settings.showExplanations !== false && selectedCand.explanation) {
          const rText = document.createElement('div');
          rText.className = 'ca-explain-text';
          rText.textContent = selectedCand.explanation.reasons.join(' ') || selectedCand.explanation.summary;
          panel.appendChild(rText);

          if (selectedCand.explanation.weaknesses && selectedCand.explanation.weaknesses.length > 0) {
            const wText = document.createElement('div');
            wText.className = 'ca-explain-weakness';
            wText.textContent = selectedCand.explanation.weaknesses.join(' ');
            panel.appendChild(wText);
          }
        }
      }
    }

    applyBoardHighlights(shadowRoot);
  }

  // ===========================================================================
  // MILESTONE 6 — Blind Mode & Puzzle Training UI Rendering
  // ===========================================================================

  function puzzleBoardOrient() {
    const orient = getSettings().boardOrientation || 'auto';
    if (orient === 'white' || orient === 'black') return orient;
    return puzzleSession ? puzzleSession.startTurn : resolveBoardOrientation();
  }

  function getActiveTrainingFen() {
    if (getSettings().puzzleMode && puzzleSession) {
      return puzzleSession.currentFen;
    }
    return getActiveAnalysisFEN() || lastFEN || lastAnalyzedFEN || (chessApi() ? chessApi().START_FEN : null);
  }

  function refreshBoardForCurrentContext(shadowRoot) {
    if (!shadowRoot) return;
    const settings = getSettings();
    if (settings.puzzleMode && puzzleSession) {
      updateMiniBoard(shadowRoot, puzzleSession.currentFen, puzzleBoardOrient());
      updateArrows(shadowRoot, [], puzzleBoardOrient());
    } else {
      const f = getActiveAnalysisFEN() || lastFEN || lastAnalyzedFEN;
      if (f) {
        const orient = resolveBoardOrientation();
        updateMiniBoard(shadowRoot, f, orient);
        updateArrows(shadowRoot, getArrowsLinesForView() || [], orient);
      }
    }
  }

  function triggerBlindPeek(shadowRoot, durationMs = 2000) {
    clearTimeout(blindPeekTimer);
    blindPeekUntil = Date.now() + durationMs;
    refreshBoardForCurrentContext(shadowRoot);
    blindPeekTimer = setTimeout(() => {
      blindPeekUntil = 0;
      refreshBoardForCurrentContext(shadowRoot);
    }, durationMs);
  }

  function startBlindDrill(shadowRoot, kind) {
    const bApi = blindApi();
    if (!bApi || !shadowRoot) return;
    blindLastResult = null;
    if (kind === 'coordinate') {
      blindDrill = bApi.generateCoordinateDrill();
    } else if (kind === 'recall') {
      blindDrill = bApi.generateRecallDrill(getActiveTrainingFen());
    } else if (kind === 'visualize') {
      blindDrill = bApi.generateVisualizationDrill(getActiveTrainingFen(), 2);
    } else {
      blindDrill = null;
    }
    refreshBoardForCurrentContext(shadowRoot);
    refreshBlindModeView(shadowRoot);
  }

  function refreshBlindModeView(shadowRoot) {
    if (!shadowRoot) return;
    const settings = getSettings();
    const panel = shadowRoot.getElementById('ca-blind-panel');
    const bApi = blindApi();

    if (!settings.blindMode || !bApi) {
      blindDrill = null;
      blindLastResult = null;
      if (panel) {
        panel.classList.add('ca-hidden');
        panel.textContent = '';
      }
      refreshBoardForCurrentContext(shadowRoot);
      return;
    }

    if (!panel) {
      refreshBoardForCurrentContext(shadowRoot);
      return;
    }

    panel.classList.remove('ca-hidden');
    panel.textContent = '';

    const sub = document.createElement('div');
    sub.className = 'ca-panel-subhead';
    const titleSpan = document.createElement('span');
    const pct = blindStats.total > 0 ? `${Math.round((blindStats.correct / blindStats.total) * 100)}%` : '—';
    titleSpan.textContent = `Blindfold · ${blindStats.correct}/${blindStats.total} (${pct})`;

    const rightBtns = document.createElement('div');
    rightBtns.className = 'ca-training-actions';
    const peekBtn = document.createElement('button');
    peekBtn.type = 'button';
    peekBtn.className = 'ca-mini-action';
    peekBtn.id = 'ca-blind-peek-btn';
    peekBtn.textContent = 'Peek 2s';
    rightBtns.appendChild(peekBtn);
    sub.appendChild(titleSpan);
    sub.appendChild(rightBtns);
    panel.appendChild(sub);

    const drillBar = document.createElement('div');
    drillBar.className = 'ca-training-actions';
    for (const d of [
      { id: 'free', label: 'Free' },
      { id: 'coordinate', label: 'Coords' },
      { id: 'recall', label: 'Recall' },
      { id: 'visualize', label: 'Visualize' },
    ]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isCur = (d.id === 'free' && !blindDrill) || (blindDrill && blindDrill.kind === d.id);
      btn.className = `ca-mini-action${isCur ? ' ca-active' : ''}`;
      btn.dataset.blindDrillKind = d.id;
      btn.textContent = d.label;
      drillBar.appendChild(btn);
    }
    panel.appendChild(drillBar);

    if (blindDrill) {
      const promptEl = document.createElement('div');
      promptEl.className = 'ca-explain-text';
      promptEl.textContent = blindDrill.prompt;
      panel.appendChild(promptEl);

      if (blindDrill.subKind === 'identify_square' && Array.isArray(blindDrill.choices)) {
        const optWrap = document.createElement('div');
        optWrap.className = 'ca-quiz-options';
        for (const ch of blindDrill.choices) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'ca-mini-action';
          btn.dataset.blindChoice = ch;
          btn.textContent = ch;
          optWrap.appendChild(btn);
        }
        panel.appendChild(optWrap);
      }

      if (blindLastResult) {
        const fb = document.createElement('div');
        fb.className = `ca-training-feedback ${blindLastResult.correct ? 'ca-ok' : 'ca-err'}`;
        fb.textContent = blindLastResult.feedback;
        panel.appendChild(fb);

        const nextRow = document.createElement('div');
        nextRow.className = 'ca-training-actions';
        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'ca-mini-action ca-active';
        nextBtn.id = 'ca-blind-next-drill';
        nextBtn.textContent = 'Next Drill';
        nextRow.appendChild(nextBtn);
        panel.appendChild(nextRow);
      }
    } else {
      const note = document.createElement('div');
      note.className = 'ca-training-meta';
      note.textContent = `Mask: ${settings.blindPreset.replace('_', ' ')}${settings.blindHideCoords ? ' · Coords hidden' : ''}. Pick a drill above or play blindfold.`;
      panel.appendChild(note);
    }

    refreshBoardForCurrentContext(shadowRoot);
  }

  function startOrRefreshPuzzleMode(shadowRoot, advanceNext = false) {
    if (!shadowRoot) return;
    const settings = getSettings();
    const pApi = puzzlesApi();

    if (!settings.puzzleMode || !pApi) {
      puzzleSession = null;
      puzzleSelectedSq = null;
      puzzleCustomOpen = false;
      puzzleCustomPendingReqId = null;
      puzzlePendingCandidateMove = null;
      const panel = shadowRoot.getElementById('ca-puzzle-panel');
      if (panel) {
        panel.classList.add('ca-hidden');
        panel.textContent = '';
      }
      refreshAnalysisPanel(shadowRoot);
      refreshCoachPanel(shadowRoot);
      const bestLabelEl = shadowRoot.getElementById('ca-best-label');
      if (bestLabelEl) {
        const curMode = normalizeEngineMode(settings.engineMode);
        bestLabelEl.textContent = curMode === 'human' ? 'Human Move' : (curMode === 'neural' ? 'Neural Best' : 'Best Move');
      }
      if (lastFEN) {
        analyzeCurrentPosition(false);
      }
      return;
    }

    let pool = pApi.filterCatalog(settings.puzzleDifficulty, settings.puzzleTheme);
    if (pool.length === 0) pool = pApi.CATALOG;

    if (!puzzleSession || advanceNext) {
      const solvedIds = (settings.puzzleStats && settings.puzzleStats.solvedIds) || [];
      const currentInPool = puzzleSession && !puzzleSession.isCustom && pool.some((p) => p.id === puzzleSession.id);
      if (advanceNext && currentInPool) {
        const start = (puzzleCatalogIdx + 1) % pool.length;
        let nextIdx = start;
        for (let offset = 0; offset < pool.length; offset++) {
          const idx = (start + offset) % pool.length;
          if (!solvedIds.includes(pool[idx].id)) {
            nextIdx = idx;
            break;
          }
        }
        puzzleCatalogIdx = nextIdx;
      } else {
        const firstUnsolved = pool.findIndex((p) => !solvedIds.includes(p.id));
        puzzleCatalogIdx = firstUnsolved >= 0 ? firstUnsolved : 0;
      }

      const chosen = pool[puzzleCatalogIdx] || pool[0];
      puzzleSession = pApi.createSession(chosen);
      puzzleSelectedSq = null;
      puzzleCustomPendingReqId = null;
      puzzlePendingCandidateMove = null;
    }

    // Stop host search so it doesn't clutter puzzle state
    clearTimeout(analysisWatchdog);
    activeRequestId++;
    neuralAnalyzeToken++;
    if (normalizeEngineMode(settings.engineMode) === 'neural' && neuralApi()) {
      neuralApi().stop();
    }
    chrome.runtime.sendMessage({ type: 'STOP_ENGINE', requestId: activeRequestId }).catch(() => {});

    const bestLabelEl = shadowRoot.getElementById('ca-best-label');
    if (bestLabelEl) bestLabelEl.textContent = 'Puzzle';
    setBestMoveSummary(shadowRoot, {
      evalText: puzzleSession.startTurn === 'white' ? '♔' : '♚',
      moveText: puzzleSession.title,
      depthText: (pApi.THEMES[puzzleSession.theme] || puzzleSession.theme).slice(0, 10),
      tone: 'neutral',
    });
    updateArrows(shadowRoot, [], puzzleBoardOrient());
    updateMiniBoard(shadowRoot, puzzleSession.currentFen, puzzleBoardOrient());
    setStatus(shadowRoot, `Puzzle: ${puzzleSession.title} (${puzzleSession.startTurn} to move)`, 'active');
    if (settings.threatDetection) refreshThreatDetection(shadowRoot, puzzleSession.currentFen);
    refreshPuzzlePanel(shadowRoot);
    refreshCoachPanel(shadowRoot);
  }

  function handlePuzzleMoveAttempt(shadowRoot, moveText) {
    const pApi = puzzlesApi();
    if (!shadowRoot || !pApi || !puzzleSession || !moveText) return;

    const settings = getSettings();
    // For open custom FEN without predefined solution or cached engine move, ask Stockfish first!
    if (puzzleSession.isCustom && (!puzzleSession.solution || puzzleSession.solution.length === 0) && !puzzleSession.customEngineBestMove) {
      const checkRes = chessApi() ? chessApi().makeMove(puzzleSession.currentFen, moveText) : null;
      if (!checkRes && !/^[a-h][1-8][a-h][1-8]$/i.test(moveText.trim())) {
        puzzleSession = { ...puzzleSession, lastFeedback: `Illegal move "${moveText}".` };
        refreshPuzzlePanel(shadowRoot);
        return;
      }
      puzzlePendingCandidateMove = moveText;
      activeRequestId++;
      puzzleCustomPendingReqId = activeRequestId;
      puzzleSession = { ...puzzleSession, lastFeedback: `Checking "${moveText}" with Stockfish…` };
      refreshPuzzlePanel(shadowRoot);
      chrome.runtime.sendMessage({
        type: 'ANALYZE_FEN',
        fen: puzzleSession.currentFen,
        depth: 14,
        elo: 3600,
        multiPV: 1,
        hashMB: 16,
        requestId: puzzleCustomPendingReqId,
      }).catch(() => {});
      return;
    }

    const res = pApi.submitMove(puzzleSession, moveText, {
      engineBestMove: puzzleSession.customEngineBestMove || null,
    });
    puzzleSession = res.session;
    puzzleSelectedSq = null;

    if (res.solved) {
      const nextStats = pApi.applyResultToStats(settings.puzzleStats, puzzleSession, true);
      updateSettings({ puzzleStats: nextStats }, true);
      syncSettingsDrawerUI(shadowRoot, getSettings());
      soundApi.playCue('result');
    } else if (res.wrongMove && !puzzleSession._recordedFail) {
      puzzleSession._recordedFail = true;
      const nextStats = pApi.applyResultToStats(settings.puzzleStats, puzzleSession, false);
      updateSettings({ puzzleStats: nextStats }, true);
      syncSettingsDrawerUI(shadowRoot, getSettings());
    }

    updateMiniBoard(shadowRoot, puzzleSession.currentFen, puzzleBoardOrient());
    if (getSettings().threatDetection) refreshThreatDetection(shadowRoot, puzzleSession.currentFen);
    refreshPuzzlePanel(shadowRoot);
  }

  function refreshPuzzlePanel(shadowRoot) {
    if (!shadowRoot) return;
    const settings = getSettings();
    const panel = shadowRoot.getElementById('ca-puzzle-panel');
    const pApi = puzzlesApi();

    if (!settings.puzzleMode || !pApi || !puzzleSession) {
      if (panel) {
        panel.classList.add('ca-hidden');
        panel.textContent = '';
      }
      return;
    }

    panel.classList.remove('ca-hidden');
    panel.textContent = '';

    const sub = document.createElement('div');
    sub.className = 'ca-panel-subhead';
    const themeTitle = pApi.THEMES[puzzleSession.theme] || puzzleSession.theme || 'Custom';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = `${themeTitle} · ${puzzleSession.difficulty}`;

    const topActions = document.createElement('div');
    topActions.className = 'ca-training-actions';
    for (const b of [
      { id: 'ca-puzzle-from-board', text: 'From Board', title: 'Load current live game board into Puzzle Trainer' },
      { id: 'ca-puzzle-custom-btn', text: 'Custom', active: puzzleCustomOpen, title: 'Load any custom FEN puzzle' },
      { id: 'ca-puzzle-next-btn', text: 'Next', title: 'Load next puzzle matching filters' },
    ]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ca-mini-action${b.active ? ' ca-active' : ''}`;
      btn.id = b.id;
      btn.title = b.title;
      btn.textContent = b.text;
      topActions.appendChild(btn);
    }
    sub.appendChild(titleSpan);
    sub.appendChild(topActions);
    panel.appendChild(sub);

    if (puzzleCustomOpen) {
      const cBox = document.createElement('div');
      cBox.className = 'ca-puzzle-custom-box';
      const fenIn = document.createElement('input');
      fenIn.type = 'text';
      fenIn.className = 'ca-text-input';
      fenIn.id = 'ca-puzzle-fen-input';
      fenIn.placeholder = 'Paste FEN string...';
      fenIn.value = puzzleSession.isCustom ? puzzleSession.fen : '';

      const solIn = document.createElement('input');
      solIn.type = 'text';
      solIn.className = 'ca-text-input';
      solIn.id = 'ca-puzzle-sol-input';
      solIn.placeholder = 'Optional solution (e.g. Rd8# or empty to verify w/ engine)';

      const loadRow = document.createElement('div');
      loadRow.className = 'ca-training-actions';
      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.className = 'ca-mini-action ca-active';
      loadBtn.id = 'ca-puzzle-load-fen-btn';
      loadBtn.textContent = 'Load FEN';
      loadRow.appendChild(loadBtn);

      cBox.appendChild(fenIn);
      cBox.appendChild(solIn);
      cBox.appendChild(loadRow);
      panel.appendChild(cBox);
    }

    const fbClass = puzzleSession.status === 'solved'
      ? ' ca-ok'
      : puzzleSession.status === 'failed'
        ? ' ca-err'
        : '';
    const fb = document.createElement('div');
    fb.className = `ca-training-feedback${fbClass}`;
    fb.id = 'ca-puzzle-feedback';
    fb.textContent = puzzleSession.lastFeedback;
    panel.appendChild(fb);

    // Move form (works in BOTH Full and Compact Mode!) + control actions
    const form = document.createElement('form');
    form.className = 'ca-puzzle-form';
    form.id = 'ca-puzzle-form';
    const moveIn = document.createElement('input');
    moveIn.type = 'text';
    moveIn.className = 'ca-text-input';
    moveIn.id = 'ca-puzzle-move-input';
    moveIn.placeholder = puzzleSession.status === 'solved' ? 'Solved! Click Next' : 'Click board squares or type SAN (e.g. Rd8#)';
    moveIn.disabled = puzzleSession.status === 'solved';

    const playBtn = document.createElement('button');
    playBtn.type = 'submit';
    playBtn.className = 'ca-mini-action ca-active';
    playBtn.id = 'ca-puzzle-play-btn';
    playBtn.textContent = 'Play';
    playBtn.disabled = puzzleSession.status === 'solved';

    form.appendChild(moveIn);
    form.appendChild(playBtn);
    panel.appendChild(form);

    const ctlRow = document.createElement('div');
    ctlRow.className = 'ca-panel-subhead';
    const ctlBtns = document.createElement('div');
    ctlBtns.className = 'ca-training-actions';
    for (const c of [
      { id: 'ca-puzzle-hint-btn', text: 'Hint' },
      { id: 'ca-puzzle-sol-btn', text: 'Solution' },
      { id: 'ca-puzzle-reset-btn', text: 'Retry' },
    ]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ca-mini-action';
      btn.id = c.id;
      btn.textContent = c.text;
      ctlBtns.appendChild(btn);
    }
    const stats = settings.puzzleStats || { solved: 0, streak: 0, bestStreak: 0 };
    const statSpan = document.createElement('span');
    statSpan.className = 'ca-training-meta';
    statSpan.id = 'ca-puzzle-stats-bar';
    statSpan.textContent = `Solved ${stats.solved || 0} · Streak ${stats.streak || 0} (Best ${stats.bestStreak || 0})`;

    ctlRow.appendChild(ctlBtns);
    ctlRow.appendChild(statSpan);
    panel.appendChild(ctlRow);

    applyBoardHighlights(shadowRoot);
  }

  // ===========================================================================
  // MILESTONE 7 — Advanced Analysis, Eval Graph, Variations & PGN/FEN
  // ===========================================================================

  function getTimelineAnchorFen(ply = gameCursor) {
    if (ply === 0) return gameStartFen || lastFEN || (chessApi() ? chessApi().START_FEN : null);
    if (ply > 0 && gameMoves[ply - 1]) return gameMoves[ply - 1].fenAfter;
    if (gameMoves.length > 0) return gameMoves[gameMoves.length - 1].fenAfter;
    return gameStartFen || lastFEN || (chessApi() ? chessApi().START_FEN : null);
  }

  function ensureVariationExplorer() {
    if (!variationExplorer && analysisApi()) {
      const ply = gameCursor >= 0 ? gameCursor : gameMoves.length;
      const anchor = getTimelineAnchorFen(ply);
      if (anchor) variationExplorer = analysisApi().createVariationExplorer(anchor);
    }
    return variationExplorer;
  }

  function jumpToAnalysisPly(shadowRoot, ply) {
    if (!shadowRoot) return;
    const maxPly = gameMoves.length;
    const clamped = Math.max(0, Math.min(maxPly, ply));
    gameCursor = (gameSource === 'live' && clamped === maxPly) ? -1 : clamped;
    variationExplorer = null;
    varSelectedSq = null;
    lastLines = null;
    lastRawLines = null;
    lastNeuralResult = null;
    lastNeuralFen = null;
    selectedSuggestionIdx = 0;
    selectedThreatId = null;
    currentQuizState = { revealed: false, guessResult: null, shuffledUcis: [] };
    resetCoachTransientState();
    analyzeCurrentPosition(gameCursor !== -1 || !!variationExplorer);
  }

  // Auto Play advances only an in-memory variation on an imported local board.
  // No site events, board clicks or external game mutations.
  let localPlay = null;
  function endLocalPlay() {
    if (!localPlay) return;
    clearTimeout(localPlay.timer);
    localPlay = null;
    const btn = window.__chessAssistantUI?.shadowRoot.getElementById('ca-local-play');
    if (btn) {
      btn.textContent = 'Auto Play';
      if (btn.previousElementSibling) btn.previousElementSibling.textContent = 'Local practice · both sides';
      btn.setAttribute('aria-pressed', 'false');
      btn.classList.remove('ca-active');
    }
  }

  function canPlayLocally() {
    const s = getSettings();
    return (gameSource === 'fen' || gameSource === 'pgn') && s.advancedAnalysis &&
      !historyViewActive && !s.puzzleMode && !s.minimized && !document.hidden &&
      !gameScanActive && !analysisIoOpen && reviewView === 'board';
  }

  function startLocalPlay() {
    if (localPlay) return endLocalPlay();
    if (!canPlayLocally()) return;
    const fen = getActiveAnalysisFEN();
    if (!fen || analysisApi().resolveTerminalScore(fen)) return;
    const explorer = ensureVariationExplorer();
    if (!explorer || explorer.currentFen() !== fen) return;
    localPlay = { explorer, fen, mode: normalizeEngineMode(getSettings().engineMode),
      count: 0, seen: new Map([[analysisApi().positionCoreKey(fen), 1]]) };
    requestLocalMove();
  }

  function requestLocalMove() {
    const session = localPlay;
    session.pending = true;
    session.timer = setTimeout(() => {
      if (localPlay === session) endLocalPlay();
    }, 30000);
    analyzeCurrentPosition(true, { localSession: session });
  }

  function queueLocalMove(fen, move, mode) {
    const session = localPlay;
    if (!session?.pending || session.fen !== fen || session.mode !== mode) return;
    session.pending = false;
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      if (session !== localPlay) return;
      if (!canPlayLocally() || session.explorer !== variationExplorer ||
          normalizeEngineMode(getSettings().engineMode) !== mode || getActiveAnalysisFEN() !== fen ||
          !isMoveLegalForFEN(fen, move)) return endLocalPlay();
      const node = session.explorer.playMove(move);
      if (!node) return endLocalPlay();
      session.fen = session.explorer.currentFen();
      const key = analysisApi().positionCoreKey(session.fen);
      session.seen.set(key, (session.seen.get(key) || 0) + 1);
      varSelectedSq = lastLines = lastRawLines = lastNeuralResult = lastNeuralFen = null;
      selectedSuggestionIdx = 0;
      currentQuizState = { revealed: false, guessResult: null, shuffledUcis: [] };
      resetCoachTransientState();
      if (++session.count >= 40 || session.seen.get(key) >= 3 ||
          Number(session.fen.split(' ')[4]) >= 100 || analysisApi().resolveTerminalScore(session.fen)) {
        endLocalPlay();
        analyzeCurrentPosition(true);
      } else requestLocalMove();
    }, 1000);
  }

  function playVariationMove(shadowRoot, uciOrSan) {
    const exp = ensureVariationExplorer();
    if (!exp) return false;
    const node = exp.playMove(uciOrSan);
    if (!node) return false;
    varSelectedSq = null;
    lastLines = null;
    lastRawLines = null;
    lastNeuralResult = null;
    lastNeuralFen = null;
    selectedSuggestionIdx = 0;
    selectedThreatId = null;
    currentQuizState = { revealed: false, guessResult: null, shuffledUcis: [] };
    resetCoachTransientState();
    analyzeCurrentPosition(true);
    return true;
  }

  function resetVariationExplorer(shadowRoot) {
    if (!variationExplorer) return;
    variationExplorer.reset();
    variationExplorer = null;
    varSelectedSq = null;
    lastLines = null;
    lastRawLines = null;
    lastNeuralResult = null;
    lastNeuralFen = null;
    resetCoachTransientState();
    analyzeCurrentPosition(true);
  }

  function stepNextPVMove(shadowRoot) {
    const curMode = normalizeEngineMode(getSettings().engineMode);
    const activeLines = curMode === 'neural' ? (lastNeuralResult && lastNeuralResult.lines) : lastLines;
    const idx = Math.min(selectedSuggestionIdx || 0, (activeLines?.length || 1) - 1);
    const pvMove = activeLines && activeLines[idx] && activeLines[idx].pv && activeLines[idx].pv[0];
    if (pvMove) {
      playVariationMove(shadowRoot, pvMove);
    }
  }

  function triggerDeepAnalysis(shadowRoot) {
    if (getSettings().puzzleMode && puzzleSession) return;
    analyzeCurrentPosition(true, { deep: true, forceFresh: true });
  }

  function runNextNeuralScanStep(shadowRoot) {
    if (!gameScanActive || gameScanSource !== 'chessio-neural') return;
    const nApi = neuralApi();
    const nCache = getNeuralCache();
    const anApi = analysisApi();
    const settings = getSettings();
    if (!nApi || normalizeEngineMode(settings.engineMode) !== 'neural') {
      gameScanActive = false;
      gameScanQueue = [];
      gameScanReqId = null;
      refreshAnalysisPanel(shadowRoot);
      refreshCoachPanel(shadowRoot);
      return;
    }

    const filter = getActiveNeuralFilter(settings);
    while (gameScanQueue.length > 0) {
      const fen = gameScanQueue[0];
      if (nCache && nCache.getByFenAny(fen, { ...filter, minTimeMs: filter.maxTimeMs })) {
        gameScanQueue.shift();
        continue;
      }
      break;
    }

    if (gameScanQueue.length === 0) {
      gameScanActive = false;
      gameScanReqId = null;
      refreshAnalysisPanel(shadowRoot);
      refreshCoachPanel(shadowRoot);
      const curFen = getActiveAnalysisFEN();
      if (curFen) analyzeCurrentPosition(false);
      soundApi.showToast(shadowRoot, 'Neural game scan complete', getSettings().notificationsEnabled);
      return;
    }

    const nextFen = gameScanQueue[0];
    clearTimeout(analysisWatchdog);
    activeRequestId++;
    const scanId = ++neuralAnalyzeToken;
    gameScanReqId = scanId;
    const ui = window.__chessAssistantUI;
    if (ui) {
      ui.setStatus(`Scanning game with Chessio Neural (${gameScanQueue.length} pos left)…`, 'active');
    }
    refreshAnalysisPanel(shadowRoot);

    const scanSettings = getSettings();
    const scanFilter = getActiveNeuralFilter(scanSettings);
    nApi.analyze(nextFen, { modelVersion: scanFilter.modelKey, multiPV: 1, policyOrdering: false,
      ...(scanFilter.modelKey === 'v2c' ? { maxTimeMs: scanFilter.maxTimeMs } : {}) }).then(
      (neuralRes) => {
        if (!gameScanActive || gameScanSource !== 'chessio-neural' || gameScanReqId !== scanId) return;
        if (normalizeEngineMode(getSettings().engineMode) !== 'neural') return;

        const scannedFen = gameScanQueue.shift();
        if (scannedFen && neuralRes) {
          const resolvedSrc = neuralRes.engineSource || scanFilter.engineSource;
          const enriched = {
            ...neuralRes,
            fen: scannedFen,
            modelKey: neuralRes.modelKey || scanFilter.modelKey,
            engineSource: resolvedSrc,
            source: resolvedSrc,
            engineLabel: resolvedSrc === 'chessio-neural-v2c' ? 'Chessio Neural V2-C' : 'Chessio Neural V1',
            policyOrdering: false,
            scorePerspective: 'white',
          };
          if (nCache) {
            nCache.set(scannedFen, {
              modelKey: enriched.modelKey,
              engineSource: enriched.engineSource,
              modelHash: enriched.modelHash,
              modelVersion: enriched.modelVersion,
              searchDepth: enriched.searchDepth ?? scanFilter.searchDepth,
              maxTimeMs: enriched.searchConfig?.maxTimeMs ?? scanFilter.maxTimeMs ?? 0,
              quiescenceDepth: enriched.quiescenceDepth ?? scanFilter.quiescenceDepth,
              multiPV: 1,
              nodeLimit: enriched.searchConfig?.nodeLimit ?? scanFilter.nodeLimit,
              policyOrdering: false,
              exactRootRanking: true,
              useAlphaBeta: true,
            }, enriched);
          }
          if (anApi) {
            neuralPositionResults.set(anApi.positionCoreKey(scannedFen), enriched);
          }
          const matchedPly = (() => {
            if (gameStartFen && fenPositionKey(gameStartFen) === fenPositionKey(scannedFen)) return 0;
            const mv = gameMoves.find((m) => fenPositionKey(m.fenAfter) === fenPositionKey(scannedFen));
            return mv ? mv.ply : null;
          })();
          const nHist = getNeuralHistory();
          if (nHist) nHist.record(enriched, { ply: matchedPly, fen: scannedFen, multiPV: 1 });
        }
        runNextNeuralScanStep(window.__chessAssistantUI ? window.__chessAssistantUI.shadowRoot : shadowRoot);
      },
      (err) => {
        if (!gameScanActive || gameScanSource !== 'chessio-neural' || gameScanReqId !== scanId) return;
        gameScanActive = false;
        gameScanQueue = [];
        gameScanReqId = null;
        if (ui && err && !err.aborted && err.code !== 'STOPPED' && err.code !== 'CANCELLED') {
          ui.setStatus(`Neural scan stopped: ${err.message || err.code}`, 'error');
        }
        refreshAnalysisPanel(window.__chessAssistantUI ? window.__chessAssistantUI.shadowRoot : shadowRoot);
        refreshCoachPanel(window.__chessAssistantUI ? window.__chessAssistantUI.shadowRoot : shadowRoot);
      }
    );
  }

  function runNextGameScanStep(shadowRoot) {
    if (!gameScanActive) return;
    if (gameScanSource === 'chessio-neural') {
      runNextNeuralScanStep(shadowRoot);
      return;
    }
    const cache = getEvalCache();
    const anApi = analysisApi();
    while (gameScanQueue.length > 0) {
      const fen = gameScanQueue[0];
      if (cache && cache.getByFenAny(fen)) {
        gameScanQueue.shift();
        continue;
      }
      const termScore = anApi && typeof anApi.resolveTerminalScore === 'function'
        ? anApi.resolveTerminalScore(fen)
        : null;
      if (termScore && cache) {
        cache.set(fen, { elo: 3600, depth: 0, multiPV: 1, engineSource: 'stockfish' }, {
          engineSource: 'stockfish',
          bestMove: '(none)',
          lines: [{ rank: 1, depth: 0, score: termScore, pv: [] }],
          depth: 0,
          multiPV: 1,
        });
        gameScanQueue.shift();
        continue;
      }
      break;
    }

    if (gameScanQueue.length === 0) {
      gameScanActive = false;
      gameScanReqId = null;
      refreshAnalysisPanel(shadowRoot);
      refreshCoachPanel(shadowRoot);
      const curFen = getActiveAnalysisFEN();
      if (curFen) analyzeCurrentPosition(false);
      soundApi.showToast(shadowRoot, 'Game scan complete', getSettings().notificationsEnabled);
      return;
    }

    const nextFen = gameScanQueue[0];
    clearTimeout(analysisWatchdog);
    activeRequestId++;
    gameScanReqId = activeRequestId;
    const settings = getSettings();
    const ui = window.__chessAssistantUI;
    if (ui) {
      ui.setStatus(`Scanning game (${gameScanQueue.length} pos left)…`, 'active');
    }
    refreshAnalysisPanel(shadowRoot);
    chrome.runtime.sendMessage({
      type: 'ANALYZE_FEN',
      fen: nextFen,
      depth: 12,
      elo: 3600,
      multiPV: 1,
      hashMB: settings.hashMB || 16,
      movetimeMs: 1400,
      requestId: gameScanReqId,
    });
  }

  function startOrStopGameScan(shadowRoot, forAccuracy = false) {
    endLocalPlay();
    if (gameScanActive) {
      const wasNeural = gameScanSource === 'chessio-neural';
      gameScanActive = false;
      gameScanQueue = [];
      gameScanReqId = null;
      activeRequestId++;
      neuralAnalyzeToken++;
      if (wasNeural && neuralApi()) {
        neuralApi().stop();
      } else {
        chrome.runtime.sendMessage({ type: 'STOP_ENGINE', requestId: activeRequestId }).catch(() => {});
      }
      refreshAnalysisPanel(shadowRoot);
      refreshCoachPanel(shadowRoot);
      return;
    }

    const settings = getSettings();
    const curMode = normalizeEngineMode(settings.engineMode);
    gameScanSource = !forAccuracy && curMode === 'neural' ? 'chessio-neural' : 'stockfish';

    const fens = [];
    const seen = new Set();
    const addFen = (f) => {
      if (!f) return;
      const k = analysisApi().positionCoreKey(f);
      if (!seen.has(k)) {
        seen.add(k);
        fens.push(f);
      }
    };
    addFen(gameStartFen || (chessApi() ? chessApi().START_FEN : null));
    for (const m of gameMoves) addFen(m.fenAfter);

    if (gameScanSource === 'chessio-neural') {
      const nCache = getNeuralCache();
      const filter = getActiveNeuralFilter(settings);
      gameScanQueue = fens.filter((f) => !(nCache && nCache.getByFenAny(f, { ...filter, minTimeMs: filter.maxTimeMs })));
    } else {
      const cache = getEvalCache();
      gameScanQueue = fens.filter((f) => !(cache && cache.getByFenAny(f)));
    }

    if (gameScanQueue.length === 0) {
      refreshAnalysisPanel(shadowRoot);
      refreshCoachPanel(shadowRoot);
      soundApi.showToast(
        shadowRoot,
        gameScanSource === 'chessio-neural' ? 'All game positions evaluated by Chessio Neural' : 'All game positions already evaluated',
        settings.notificationsEnabled
      );
      return;
    }
    gameScanActive = true;
    runNextGameScanStep(shadowRoot);
  }

  function loadImportedPGNOrFEN(shadowRoot, rawText, forcedKind = null, opts = {}) {
    endLocalPlay();
    const chess = chessApi();
    if (!chess || !rawText || !rawText.trim()) {
      return { ok: false, error: 'Please paste a PGN or FEN string.' };
    }
    const text = rawText.trim();
    reviewView = 'summary';
    gameScanActive = false;
    gameScanQueue = [];
    gameScanReqId = null;
    variationExplorer = null;
    varSelectedSq = null;
    lastLines = null;
    lastRawLines = null;
    lastNeuralResult = null;
    lastNeuralFen = null;
    if (!opts.keepLegacyCache) legacySnapshotCache = null;
    neuralPositionResults.clear();
    if (neuralHistoryInstance) neuralHistoryInstance.clear();
    resetCoachTransientState();

    if (forcedKind === 'fen' || (!forcedKind && chess.parseFEN(text))) {
      const parsedFen = chess.parseFEN(text);
      if (!parsedFen) return { ok: false, error: 'Invalid FEN format.' };
      multiGameImports = null;
      gameSource = 'fen';
      reviewView = 'board';
      gameExtractionStatus = 'start';
      gameStartFen = chess.generateFEN(parsedFen);
      gameHeaders = { Event: 'Imported FEN' };
      gameMoves = [];
      gameCursor = 0;
      analysisIoOpen = false;
      if (!opts.deferAnalysis) analyzeCurrentPosition(true);
      return { ok: true, kind: 'fen' };
    }

    const multi = typeof chess.parseMultiPGN === 'function' ? chess.parseMultiPGN(text) : null;
    if (multi && multi.games && multi.games.length > 1) {
      const validGames = multi.games.filter((g) => g.ok || g.moves.length > 0);
      if (validGames.length === 0) {
        return { ok: false, error: multi.error || 'Could not parse any valid game in PGN.' };
      }
      multiGameImports = validGames;
      const pickIdx = Math.max(0, Math.min(validGames.length - 1, opts.gameIndex || 0));
      const picked = validGames[pickIdx];
      gameSource = 'pgn';
      gameStartFen = picked.startFen;
      gameHeaders = { ...picked.headers };
      if (picked.result && picked.result !== '*') gameHeaders.Result = picked.result;
      gameExtractionStatus = picked.ok ? 'ok' : 'partial';
      gameMoves = picked.moves;
      gameCursor = picked.moves.length;
      if (opts.closeIo) analysisIoOpen = false;
      analyzeCurrentPosition(true);
      return { ok: picked.ok, error: picked.error, kind: 'pgn', moveCount: picked.moves.length, multiCount: validGames.length };
    }

    multiGameImports = null;
    const pgnRes = chess.parsePGN(text);
    if (!pgnRes || (!pgnRes.ok && pgnRes.moves.length === 0)) {
      return { ok: false, error: (pgnRes && pgnRes.error) || 'Could not parse PGN.' };
    }
    gameSource = 'pgn';
    gameStartFen = pgnRes.startFen;
    gameHeaders = { ...pgnRes.headers };
    if (pgnRes.result && pgnRes.result !== '*') gameHeaders.Result = pgnRes.result;
    gameExtractionStatus = pgnRes.ok ? 'ok' : 'partial';
    gameMoves = pgnRes.moves;
    gameCursor = pgnRes.moves.length;
    analysisIoOpen = false;
    analyzeCurrentPosition(true);
    return { ok: pgnRes.ok, error: pgnRes.error, kind: 'pgn', moveCount: pgnRes.moves.length };
  }

  function returnToLiveGame(shadowRoot) {
    gameScanActive = false;
    gameScanQueue = [];
    gameScanReqId = null;
    multiGameImports = null;
    legacySnapshotCache = null;
    gameSource = 'live';
    gameCursor = -1;
    variationExplorer = null;
    varSelectedSq = null;
    lastLines = null;
    lastRawLines = null;
    lastNeuralResult = null;
    lastNeuralFen = null;
    resetCoachTransientState();
    if (lastFEN) syncLiveGameHistory(lastFEN, null);
    analyzeCurrentPosition(false);
  }

  async function refreshHistoryBadge(shadowRoot) {
    const lib = libraryApi();
    if (!lib || !shadowRoot) return;
    const count = await lib.countGames();
    const badge = shadowRoot.getElementById('ca-ws-history-badge');
    if (badge) {
      badge.textContent = String(count);
      badge.classList.toggle('ca-hidden', count <= 0);
    }
  }

  async function saveCurrentGameToLibrary(opts = {}) {
    const lib = libraryApi();
    const chess = chessApi();
    const anApi = analysisApi();
    const sr = opts.shadowRoot || (window.__chessAssistantUI && window.__chessAssistantUI.shadowRoot);
    if (!lib || !chess || gameMoves.length === 0) {
      return { ok: false, error: 'Play or load a game with moves before saving.' };
    }

    const startFen = gameStartFen || chess.START_FEN;
    const finalFen = gameMoves[gameMoves.length - 1]?.fenAfter || startFen;
    const completion = gameSource === 'live' ? detectGameCompletion(finalFen) : { result: gameHeaders.Result || '*' };
    const result = (gameHeaders.Result && gameHeaders.Result !== '*') ? gameHeaders.Result : (completion.result || '*');
    const settings = getSettings();
    const activeMode = normalizeEngineMode(settings.engineMode);

    const fens = [startFen, ...gameMoves.map((m) => m.fenAfter)];

    // Collect strictly isolated Stockfish snapshots
    const cache = getEvalCache();
    const evalSnapshots = {};
    if (cache) {
      for (const f of fens) {
        const hit = cache.getByFenAny(f);
        if (hit && hit.result) evalSnapshots[f] = hit.result;
      }
    }
    const sfSummary = anApi
      ? anApi.computeGameSummary(startFen, gameMoves, (f) => cache?.getByFenAny(f)?.result || null, { requireExplicitSource: true })
      : null;

    // Collect strictly isolated Chessio Neural snapshots per model (V2-C, V1, legacy)
    const nCache = getNeuralCache();
    const nFilter = getActiveNeuralFilter(settings);
    const neuralBuckets = {};
    const nEntries = nCache ? nCache.entries() : [];
    const bucketSourcesToCheck = Array.from(new Set([
      nFilter.engineSource,
      ...nEntries.map((e) => e.engineSource).filter(Boolean),
    ]));

    for (const bucketSrc of bucketSourcesToCheck) {
      const bSnaps = {};
      let bModelVersion = bucketSrc === nFilter.engineSource ? nFilter.modelVersion : null;
      let bModelHash = bucketSrc === nFilter.engineSource ? nFilter.modelHash : null;
      if (nCache) {
        fens.forEach((f, plyIdx) => {
          const hit = nCache.getByFenAny(f, { engineSource: bucketSrc });
          if (hit && hit.result) {
            bModelVersion = hit.result.modelVersion || bModelVersion;
            bModelHash = hit.result.modelHash || bModelHash;
            bSnaps[f] = {
              ...hit.result,
              fen: f,
              ply: plyIdx,
              moveIndex: plyIdx,
              moveNumber: plyIdx > 0 ? Math.ceil(plyIdx / 2) : 0,
              engineSource: bucketSrc,
            };
          }
        });
      }
      if (Object.keys(bSnaps).length > 0) {
        const bSum = (anApi && typeof anApi.computeNeuralGameSummary === 'function')
          ? anApi.computeNeuralGameSummary(startFen, gameMoves, (f) => bSnaps[f] || null, { engineSource: bucketSrc, modelHash: bModelHash })
          : null;
        neuralBuckets[bucketSrc] = {
          engineSource: bucketSrc,
          modelVersion: bModelVersion,
          modelHash: bModelHash,
          evaluatedPlies: bSum ? bSum.evaluatedPlies : Object.keys(bSnaps).length,
          neuralWhiteAvgLossCp: bSum ? bSum.neuralWhiteAvgLossCp : null,
          neuralBlackAvgLossCp: bSum ? bSum.neuralBlackAvgLossCp : null,
          snapshots: bSnaps,
        };
      }
    }

    const analysisBySource = {};
    const sfCount = Object.keys(evalSnapshots).length;
    if (sfCount > 0) {
      analysisBySource.stockfish = {
        engineSource: 'stockfish',
        evaluatedPlies: sfSummary ? sfSummary.evaluatedPlies : sfCount,
        whiteAccuracy: sfSummary ? sfSummary.whiteAccuracy : null,
        blackAccuracy: sfSummary ? sfSummary.blackAccuracy : null,
        whiteACPL: sfSummary ? sfSummary.whiteACPL : null,
        blackACPL: sfSummary ? sfSummary.blackACPL : null,
        snapshots: evalSnapshots,
      };
    }
    for (const [bSrc, bData] of Object.entries(neuralBuckets)) {
      analysisBySource[bSrc] = bData;
    }

    const activeBucket = neuralBuckets[nFilter.engineSource] || Object.values(neuralBuckets)[0] || null;
    const neuralSnapshots = activeBucket ? activeBucket.snapshots : {};
    const neuralCount = Object.keys(neuralSnapshots).length;
    const neuralModelVersion = activeBucket ? activeBucket.modelVersion : nFilter.modelVersion;
    const neuralModelHash = activeBucket ? activeBucket.modelHash : nFilter.modelHash;
    const neuralSummary = activeBucket
      ? {
          evaluatedPlies: activeBucket.evaluatedPlies,
          neuralWhiteAvgLossCp: activeBucket.neuralWhiteAvgLossCp,
          neuralBlackAvgLossCp: activeBucket.neuralBlackAvgLossCp,
        }
      : null;

    const saveSource = activeMode === 'neural'
      ? (activeBucket ? activeBucket.engineSource : (sfCount > 0 ? 'stockfish' : nFilter.engineSource))
      : (sfCount > 0 ? 'stockfish' : (activeBucket ? activeBucket.engineSource : 'stockfish'));

    const pgnStr = chess.exportPGN({ headers: { ...gameHeaders, Result: result }, startFen, moves: gameMoves, result });

    const res = await lib.saveGame({
      site: detectSite() === 'unknown' ? (gameHeaders.Site || 'Chessio') : (detectSite() === 'chesscom' ? 'Chess.com' : 'Lichess'),
      source: gameSource,
      engineSource: saveSource,
      modelVersion: neuralCount > 0 ? neuralModelVersion : null,
      modelHash: neuralCount > 0 ? neuralModelHash : null,
      headers: { ...gameHeaders, Result: result },
      startFen,
      moves: gameMoves,
      pgn: pgnStr,
      result,
      totalPlies: gameMoves.length,
      evaluatedPlies: sfSummary ? sfSummary.evaluatedPlies : 0,
      neuralEvaluatedPlies: neuralSummary ? neuralSummary.evaluatedPlies : 0,
      whiteAccuracy: sfSummary ? sfSummary.whiteAccuracy : null,
      blackAccuracy: sfSummary ? sfSummary.blackAccuracy : null,
      neuralWhiteAvgLossCp: neuralSummary ? neuralSummary.neuralWhiteAvgLossCp : null,
      neuralBlackAvgLossCp: neuralSummary ? neuralSummary.neuralBlackAvgLossCp : null,
      evalSnapshots,
      neuralSnapshots,
      analysisBySource,
    });

    if (sr) {
      refreshHistoryBadge(sr);
      if (historyViewActive) refreshHistoryPanel(sr);
      if (!opts.silent) {
        soundApi.showToast(
          sr,
          res.duplicate ? (res.updated ? 'Updated saved game' : 'Already in Game Library') : 'Saved to Game Library',
          getSettings().notificationsEnabled
        );
      }
    }
    return res;
  }

  async function reopenSavedGameFromLibrary(shadowRoot, gameId) {
    const lib = libraryApi();
    const anApi = analysisApi();
    if (!lib || !gameId) return false;
    const rec = await lib.getGame(gameId);
    if (!rec) return false;

    const cache = getEvalCache();
    const nCache = getNeuralCache();
    const sfSnaps = typeof lib.getSnapshotsForSource === 'function'
      ? lib.getSnapshotsForSource(rec, 'stockfish')
      : {};
    const neuralSnapsList = ['chessio-neural-v2c', 'chessio-neural-v1', 'chessio-neural'].flatMap((bKey) => {
      const bag = typeof lib.getSnapshotsForSource === 'function' ? lib.getSnapshotsForSource(rec, bKey) : {};
      return Object.values(bag || {}).map((s) => ({ ...s, _bucketKey: bKey }));
    });
    const unknownSnaps = typeof lib.getSnapshotsForSource === 'function'
      ? lib.getSnapshotsForSource(rec, 'unknown')
      : {};

    // Restore Stockfish snapshots ONLY into Stockfish cache
    if (cache && sfSnaps) {
      for (const [fKey, val] of Object.entries(sfSnaps)) {
        if (val && Array.isArray(val.lines) && val.lines.length > 0) {
          cache.set(val.fen || fKey, { elo: 3600, depth: val.depth || val.lines[0]?.depth || 12, multiPV: val.lines.length, engineSource: 'stockfish' }, {
            ...val,
            engineSource: 'stockfish',
          });
        }
      }
    }

    // Restore Neural snapshots ONLY into isolated Neural cache & history
    if (nCache && neuralSnapsList.length > 0) {
      const nHist = getNeuralHistory();
      if (nHist) nHist.clear();
      for (const snap of neuralSnapsList) {
        if (snap && snap.fen && snap.modelHash) {
          const restSrc = snap.engineSource || snap._bucketKey || 'chessio-neural';
          const isV2Snap = restSrc === 'chessio-neural-v2c' || String(snap.modelVersion || '').startsWith('CHN2');
          const restRes = {
            ...snap,
            source: restSrc,
            engineSource: restSrc,
            engineLabel: restSrc === 'chessio-neural-v2c' ? 'Chessio Neural V2-C' : (restSrc === 'chessio-neural-v1' ? 'Chessio Neural V1' : 'Chessio Neural'),
            scorePerspective: 'white',
          };
          nCache.set(snap.fen, {
            modelKey: snap.modelKey || (isV2Snap ? 'v2c' : 'v1'),
            engineSource: restSrc,
            modelHash: snap.modelHash,
            modelVersion: snap.modelVersion || (isV2Snap ? 'CHN2-v2-L384-H64x64-G26-P48-i8' : 'CHNN-v1'),
            searchDepth: snap.searchDepth ?? (isV2Snap ? 12 : 1),
            quiescenceDepth: snap.quiescenceDepth ?? 2,
            multiPV: Math.max(1, (snap.rankedMoves && snap.rankedMoves.length) || 3),
            nodeLimit: isV2Snap ? 250000 : 25000,
            policyOrdering: false,
            exactRootRanking: true,
            useAlphaBeta: true,
          }, restRes);
          if (anApi) {
            neuralPositionResults.set(anApi.positionCoreKey(snap.fen), restRes);
          }
          if (nHist) {
            nHist.record(restRes, { ply: typeof snap.moveIndex === 'number' ? snap.moveIndex : null, fen: snap.fen });
          }
        }
      }
    }

    // Keep legacy unattributed snapshots read-only (never mixed into Stockfish ACPL or Neural cache)
    legacySnapshotCache = (unknownSnaps && Object.keys(unknownSnaps).length > 0) ? { ...unknownSnaps } : null;

    historyViewActive = false;
    const next = updateSettings({ advancedAnalysis: true }, true);
    const host = document.getElementById('chess-assistant-host');
    const container = shadowRoot.getElementById('chess-assistant-container');
    applyVisualSettings(shadowRoot, host, container, next);
    syncSettingsDrawerUI(shadowRoot, next);

    const loadRes = loadImportedPGNOrFEN(shadowRoot, rec.pgn, 'pgn', { closeIo: true, keepLegacyCache: true });
    if (loadRes && loadRes.ok) {
      gameHeaders = { ...(rec.headers || {}), ...(gameHeaders || {}) };
      refreshHistoryPanel(shadowRoot);
      refreshAnalysisPanel(shadowRoot);
      refreshCoachPanel(shadowRoot);
      refreshBoardForCurrentContext(shadowRoot);
      const srcNote = (rec.engineSources || []).includes('chessio-neural') && !(rec.engineSources || []).includes('stockfish')
        ? 'Chessio Neural'
        : ((rec.engineSources || []).join(' + ') || 'legacy');
      soundApi.showToast(shadowRoot, `Resumed (${srcNote}): ${rec.white} vs ${rec.black}`, next.notificationsEnabled);
      return true;
    }
    return false;
  }

  async function refreshHistoryPanel(shadowRoot) {
    if (!shadowRoot) return;
    const panel = shadowRoot.getElementById('ca-history-panel');
    const lib = libraryApi();
    if (!panel) return;
    const settings = getSettings();
    if (!historyViewActive || settings.puzzleMode || !lib) {
      panel.classList.add('ca-hidden');
      panel.textContent = '';
      return;
    }

    const activeSearchInput = shadowRoot.getElementById('ca-lib-search');
    const preservedFocus = activeSearchInput && shadowRoot.activeElement === activeSearchInput;
    const preservedSelStart = activeSearchInput ? activeSearchInput.selectionStart : null;

    panel.classList.remove('ca-hidden');
    const sortBy = settings.librarySortOrder || 'newest';
    const games = await lib.listGames({ search: librarySearchQuery, sortBy });
    if (!historyViewActive) return;

    panel.textContent = '';

    // 1. Header
    const head = document.createElement('div');
    head.className = 'ca-lib-head';
    const title = document.createElement('span');
    title.className = 'ca-lib-title';
    title.textContent = 'Saved games';
    const headActions = document.createElement('div');
    headActions.className = 'ca-training-actions';

    const saveCurBtn = document.createElement('button');
    saveCurBtn.type = 'button';
    saveCurBtn.className = 'ca-mini-action ca-active';
    saveCurBtn.id = 'ca-lib-save-cur';
    saveCurBtn.textContent = 'Save game';
    headActions.appendChild(saveCurBtn);

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'ca-mini-action';
    backBtn.id = 'ca-lib-back';
    backBtn.textContent = 'Board';
    headActions.appendChild(backBtn);

    head.appendChild(title);
    head.appendChild(headActions);
    panel.appendChild(head);

    // 2. Search + Sort Controls
    const ctrls = document.createElement('div');
    ctrls.className = 'ca-lib-controls';
    const sInp = document.createElement('input');
    sInp.type = 'text';
    sInp.className = 'ca-lib-search';
    sInp.id = 'ca-lib-search';
    sInp.placeholder = 'Find a player, opening or date…';
    sInp.setAttribute('aria-label', 'Search saved games');
    sInp.value = librarySearchQuery;
    ctrls.appendChild(sInp);

    const sortRow = document.createElement('div');
    sortRow.className = 'ca-lib-sort-row';
    const sortLbl = document.createElement('span');
    sortLbl.className = 'ca-coach-disclosure';
    sortLbl.textContent = 'Sort by:';
    const sortPills = document.createElement('div');
    sortPills.className = 'ca-pill-group';
    for (const s of [
      { id: 'newest', text: 'Newest' },
      { id: 'oldest', text: 'Oldest' },
      { id: 'result', text: 'Result' },
    ]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `ca-coach-btn${sortBy === s.id ? ' ca-active' : ''}`;
      b.dataset.libSort = s.id;
      b.textContent = s.text;
      sortPills.appendChild(b);
    }
    sortRow.appendChild(sortLbl);
    sortRow.appendChild(sortPills);
    ctrls.appendChild(sortRow);
    panel.appendChild(ctrls);

    // 3. Game Cards List
    const listEl = document.createElement('div');
    listEl.className = 'ca-lib-list';
    listEl.id = 'ca-lib-list';

    if (games.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ca-analysis-empty';
      empty.id = 'ca-lib-empty';
      empty.textContent = librarySearchQuery
        ? 'No saved games match this search.'
        : 'No saved games yet. Choose Save game to keep the current game here.';
      listEl.appendChild(empty);
    } else {
      for (const g of games) {
        const card = document.createElement('div');
        card.className = 'ca-lib-item';
        card.dataset.libCard = g.id;

        const top = document.createElement('div');
        top.className = 'ca-lib-item-top';
        const ttl = document.createElement('span');
        ttl.className = 'ca-lib-item-title';
        const eloPart = (g.whiteElo || g.blackElo) ? ` (${g.whiteElo || '?'} vs ${g.blackElo || '?'})` : '';
        ttl.textContent = `${g.white} vs ${g.black}`;
        ttl.title = ttl.textContent + eloPart;
        const rBadge = document.createElement('span');
        rBadge.className = 'ca-lib-res-badge';
        rBadge.textContent = g.result && g.result !== '*' ? g.result : 'Unfinished';
        top.appendChild(ttl);
        top.appendChild(rBadge);
        card.appendChild(top);

        const meta = document.createElement('div');
        meta.className = 'ca-lib-item-meta';
        const accPart = (g.whiteAccuracy != null && g.blackAccuracy != null)
          ? ` · SF W ${g.whiteAccuracy}% / B ${g.blackAccuracy}%`
          : '';
        const neuralLossPart = (g.neuralWhiteAvgLossCp != null || g.neuralBlackAvgLossCp != null)
          ? ` · Neural Δ W ${g.neuralWhiteAvgLossCp ?? '—'}cp / B ${g.neuralBlackAvgLossCp ?? '—'}cp`
          : '';
        meta.textContent = [g.date, Math.ceil(g.totalPlies / 2) + ' moves', g.opening].filter(Boolean).join(' · ') + accPart + neuralLossPart;
        card.appendChild(meta);

        const srcRow = document.createElement('div');
        srcRow.className = 'ca-lib-source-row';
        const srcs = Array.isArray(g.engineSources) && g.engineSources.length > 0 ? g.engineSources : ['unknown'];
        for (const s of srcs) {
          const isNeuralSrcPill = (typeof lib.isNeuralSource === 'function' && lib.isNeuralSource(s)) || String(s).startsWith('chessio-neural');
          const pill = document.createElement('span');
          pill.className = `ca-src-pill ${isNeuralSrcPill ? 'ca-src-neural' : (s === 'stockfish' ? 'ca-src-sf' : 'ca-src-unknown')}`;
          if (s === 'chessio-neural-v2c') {
            pill.textContent = 'Chessio Neural V2-C';
          } else if (s === 'chessio-neural-v1') {
            pill.textContent = 'Chessio Neural V1';
          } else if (isNeuralSrcPill) {
            pill.textContent = `Chessio Neural${g.modelVersion ? ` · ${g.modelVersion}` : ''}`;
          } else if (s === 'stockfish') {
            pill.textContent = 'Stockfish';
          } else {
            pill.textContent = 'Legacy (Unknown)';
          }
          srcRow.appendChild(pill);
        }
        card.appendChild(srcRow);

        const acts = document.createElement('div');
        acts.className = 'ca-lib-item-actions';
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'ca-mini-action ca-active';
        openBtn.dataset.libOpen = g.id;
        openBtn.textContent = 'Review →';
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'ca-mini-action ca-lib-del-btn';
        delBtn.dataset.libDel = g.id;
        delBtn.textContent = 'Delete';
        acts.appendChild(openBtn);
        acts.appendChild(delBtn);
        card.appendChild(acts);

        listEl.appendChild(card);
      }
    }
    panel.appendChild(listEl);

    const foot = document.createElement('div');
    foot.className = 'ca-coach-disclosure';
    foot.textContent = 'Saved on this device.';
    panel.appendChild(foot);

    if (preservedFocus && sInp.focus) {
      sInp.focus();
      if (preservedSelStart != null && sInp.setSelectionRange) {
        sInp.setSelectionRange(preservedSelStart, preservedSelStart);
      }
    }
  }

  function buildEvalGraphSVG({ sfSummary, neuralSummary, displayMode = 'stockfish', activePly = 0, review = null }) {
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'ca-eval-graph-svg');
    svg.setAttribute('viewBox', '0 0 280 54');
    svg.setAttribute('preserveAspectRatio', 'none');

    const W = 280;
    const H = 54;
    const midY = H / 2;

    const midLine = document.createElementNS(SVG_NS, 'line');
    midLine.setAttribute('x1', '0');
    midLine.setAttribute('x2', String(W));
    midLine.setAttribute('y1', String(midY));
    midLine.setAttribute('y2', String(midY));
    midLine.setAttribute('stroke', 'rgba(255,255,255,0.16)');
    midLine.setAttribute('stroke-width', '1');
    midLine.setAttribute('stroke-dasharray', '3 3');
    svg.appendChild(midLine);

    const sfPts = (displayMode === 'stockfish' || displayMode === 'both') && sfSummary && Array.isArray(sfSummary.points)
      ? sfSummary.points
      : [];
    const nPts = (displayMode === 'chessio-neural' || displayMode === 'both') && neuralSummary && Array.isArray(neuralSummary.points)
      ? neuralSummary.points
      : [];

    const maxPtsLen = Math.max(sfPts.length, nPts.length);
    if (maxPtsLen === 0) return svg;
    const maxIdx = Math.max(1, maxPtsLen - 1);

    const mapCoords = (pts) => pts.map((p, idx) => {
      const x = maxPtsLen === 1 ? W / 2 : 6 + (idx / maxIdx) * (W - 12);
      const norm = Math.max(-1, Math.min(1, (p.whiteCP || 0) / 800));
      const y = midY - norm * (midY - 5);
      return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), p };
    });

    const sfCoords = mapCoords(sfPts);
    const nCoords = mapCoords(nPts);

    const guideTarget = sfCoords.find((c) => c.p.ply === activePly) || nCoords.find((c) => c.p.ply === activePly);
    if (guideTarget) {
      const guide = document.createElementNS(SVG_NS, 'line');
      guide.setAttribute('x1', String(guideTarget.x));
      guide.setAttribute('x2', String(guideTarget.x));
      guide.setAttribute('y1', '2');
      guide.setAttribute('y2', String(H - 2));
      guide.setAttribute('stroke', 'rgba(56, 189, 248, 0.5)');
      guide.setAttribute('stroke-width', '1');
      svg.appendChild(guide);
    }

    const toneFill = {
      best: '#4ade80',
      strong: '#38bdf8',
      good: '#94a3b8',
      warn: '#fbbf24',
      blunder: '#f87171',
    };

    if (sfCoords.length > 0) {
      const areaPts = [
        `${sfCoords[0].x},${midY}`,
        ...sfCoords.map((c) => `${c.x},${c.y}`),
        `${sfCoords[sfCoords.length - 1].x},${midY}`,
      ].join(' ');
      const poly = document.createElementNS(SVG_NS, 'polygon');
      poly.setAttribute('points', areaPts);
      poly.setAttribute('fill', 'rgba(226, 232, 240, 0.14)');
      svg.appendChild(poly);

      if (sfCoords.length > 1) {
        const line = document.createElementNS(SVG_NS, 'polyline');
        line.setAttribute('points', sfCoords.map((c) => `${c.x},${c.y}`).join(' '));
        line.setAttribute('fill', 'none');
        line.setAttribute('stroke', '#cbd5e1');
        line.setAttribute('stroke-width', '1.5');
        line.setAttribute('data-series', 'stockfish');
        svg.appendChild(line);
      }

      for (const c of sfCoords) {
        const isCur = c.p.ply === activePly;
        const reviewMark = review?.byPly.get(c.p.ply);
        const dot = document.createElementNS(SVG_NS, 'circle');
        dot.setAttribute('class', 'ca-eval-graph-pt ca-pt-stockfish');
        dot.setAttribute('cx', String(c.x));
        dot.setAttribute('cy', String(c.y));
        dot.setAttribute('r', isCur ? '3.8' : (c.p.evaluated ? '2.5' : '1.8'));
        const qTone = c.p.classification ? c.p.classification.tone : null;
        dot.setAttribute('fill', reviewMark?.color || (isCur ? '#38bdf8' : (toneFill[qTone] || (c.p.evaluated ? '#e2e8f0' : 'rgba(255,255,255,0.28)'))));
        dot.dataset.anPly = String(c.p.ply);
        dot.setAttribute('data-an-ply', String(c.p.ply));
        dot.setAttribute('data-series', 'stockfish');
        const ttl = document.createElementNS(SVG_NS, 'title');
        ttl.textContent = `Stockfish${c.p.depth ? ` D${c.p.depth}` : ''} · ${c.p.ply === 0 ? 'Start' : c.p.san}: ${c.p.evalText}${c.p.classification ? ` (${c.p.classification.label})` : ''}`;
        if (reviewMark) ttl.textContent = c.p.san + ' · ' + reviewMark.label + ' · ' + c.p.evalText;
        dot.appendChild(ttl);
        svg.appendChild(dot);
      }
    }

    if (nCoords.length > 0) {
      if (sfCoords.length === 0) {
        const areaPtsN = [
          `${nCoords[0].x},${midY}`,
          ...nCoords.map((c) => `${c.x},${c.y}`),
          `${nCoords[nCoords.length - 1].x},${midY}`,
        ].join(' ');
        const polyN = document.createElementNS(SVG_NS, 'polygon');
        polyN.setAttribute('points', areaPtsN);
        polyN.setAttribute('fill', 'rgba(192, 132, 252, 0.14)');
        svg.appendChild(polyN);
      }
      if (nCoords.length > 1) {
        const seriesSrc = (neuralSummary && neuralSummary.engineSource) || 'chessio-neural';
        const lineN = document.createElementNS(SVG_NS, 'polyline');
        lineN.setAttribute('points', nCoords.map((c) => `${c.x},${c.y}`).join(' '));
        lineN.setAttribute('fill', 'none');
        lineN.setAttribute('stroke', '#c084fc');
        lineN.setAttribute('stroke-width', '1.6');
        if (sfCoords.length > 0) lineN.setAttribute('stroke-dasharray', '4 2');
        lineN.setAttribute('data-series', seriesSrc);
        lineN.setAttribute('data-engine-family', 'chessio-neural');
        svg.appendChild(lineN);
      }

      const seriesPtSrc = (neuralSummary && neuralSummary.engineSource) || 'chessio-neural';
      for (const c of nCoords) {
        const isCur = c.p.ply === activePly;
        const rect = document.createElementNS(SVG_NS, 'rect');
        const sz = isCur ? 5.6 : (c.p.evaluated ? 4.2 : 3.2);
        const half = sz / 2;
        rect.setAttribute('class', 'ca-eval-graph-pt ca-pt-neural');
        rect.setAttribute('x', (c.x - half).toFixed(1));
        rect.setAttribute('y', (c.y - half).toFixed(1));
        rect.setAttribute('width', String(sz));
        rect.setAttribute('height', String(sz));
        rect.setAttribute('transform', `rotate(45 ${c.x} ${c.y})`);
        rect.setAttribute('fill', isCur ? '#38bdf8' : (c.p.evaluated ? '#c084fc' : 'rgba(192,132,252,0.35)'));
        rect.dataset.anPly = String(c.p.ply);
        rect.setAttribute('data-an-ply', String(c.p.ply));
        rect.setAttribute('data-series', seriesPtSrc);
        rect.setAttribute('data-engine-family', 'chessio-neural');
        const stmTxt = c.p.evaluationStmCp != null ? ` · STM ${(c.p.evaluationStmCp / 100 >= 0 ? '+' : '')}${(c.p.evaluationStmCp / 100).toFixed(2)}` : '';
        const ttl = document.createElementNS(SVG_NS, 'title');
        ttl.textContent = `Chessio Neural${c.p.modelVersion ? ` (${c.p.modelVersion})` : ''} · ${c.p.ply === 0 ? 'Start' : c.p.san}: White ${c.p.evalText}${stmTxt}`;
        rect.appendChild(ttl);
        svg.appendChild(rect);
      }
    }

    return svg;
  }

  function refreshGameOverBanner(shadowRoot) {
    if (!shadowRoot) return;
    const settings = getSettings();
    const activeFen = getActiveAnalysisFEN() || lastFEN;
    const completion = gameSource === 'live' ? detectGameCompletion(activeFen) : { ended: false };

    const wsBadge = shadowRoot.getElementById('ca-ws-analysis-badge');
    if (wsBadge) {
      if (gameMoves.length > 0) {
        const moveNum = Math.ceil(gameMoves.length / 2);
        wsBadge.textContent = completion.ended ? 'Review' : String(moveNum);
        wsBadge.title = moveNum + ' moves';
        wsBadge.classList.toggle('ca-ws-review', !!completion.ended);
        wsBadge.classList.remove('ca-hidden');
      } else if (completion.ended) {
        wsBadge.textContent = 'Review';
        wsBadge.classList.add('ca-ws-review');
        wsBadge.classList.remove('ca-hidden');
      } else {
        wsBadge.classList.add('ca-hidden');
      }
    }

    const banner = shadowRoot.getElementById('ca-gameover-banner');
    if (!banner) return;

    const showBanner = !!completion.ended && !settings.advancedAnalysis && !settings.puzzleMode;
    if (!showBanner) {
      banner.classList.add('ca-hidden');
      banner.textContent = '';
      return;
    }

    banner.classList.remove('ca-hidden');
    banner.textContent = '';

    const txt = document.createElement('span');
    txt.className = 'ca-gameover-banner-text';
    txt.textContent = completion.label || 'Game complete';
    banner.appendChild(txt);
    reviewElement(banner, 'span', 'ca-finish-note', gameMoves.length
      ? 'What would you like to review?' : 'Paste the game below to review your moves.');

    const btns = document.createElement('div');
    btns.className = 'ca-gameover-banner-actions';

    if (gameMoves.length > 0) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'ca-mini-action ca-active';
      openBtn.dataset.goAction = 'open-analysis';
      openBtn.textContent = 'Game review';
      btns.appendChild(openBtn);

      const scanBtn = document.createElement('button');
      scanBtn.type = 'button';
      scanBtn.className = 'ca-mini-action';
      scanBtn.dataset.goAction = 'scan-game';
      scanBtn.textContent = 'Scan moves';
      btns.appendChild(scanBtn);
    } else {
      const impBtn = document.createElement('button');
      impBtn.type = 'button';
      impBtn.className = 'ca-mini-action ca-active';
      impBtn.dataset.goAction = 'import-file';
      impBtn.textContent = 'Import file';
      btns.appendChild(impBtn);
    }
    reviewElement(btns, 'button', 'ca-mini-action', 'Saved games').dataset.goAction = 'history';
    banner.appendChild(btns);
  }

  function reviewElement(parent, tag, cls, text) {
    const el = document.createElement(tag);
    el.className = cls;
    if (tag === 'button') el.type = 'button';
    if (text != null) el.textContent = text;
    parent.appendChild(el);
    return el;
  }

  function reviewBadge(parent, row) {
    const badge = reviewElement(parent, 'span', 'ca-review-icon', row.symbol);
    badge.style.setProperty('--mark', row.color);
    badge.title = row.label + ' · ' + row.hint;
    return badge;
  }

  function renderMatchAccuracy(panel, summary, review, activePly, settings) {
    const card = document.createElement('div');
    card.id = 'ca-match-accuracy';
    card.className = 'ca-match-accuracy';
    const heading = document.createElement('div');
    heading.className = 'ca-accuracy-row';
    const title = document.createElement('strong');
    const partial = gameExtractionStatus === 'partial' || gameExtractionStatus === 'unavailable';
    title.textContent = partial ? 'Recorded moves only' : 'Game review';
    heading.appendChild(title);
    const coverage = document.createElement('span');
    coverage.textContent = `Stockfish · ${summary.scoredPlies}/${summary.totalPlies} plies`;
    heading.appendChild(coverage);
    card.appendChild(heading);

    if (summary.scoredPlies < summary.totalPlies) {
      reviewElement(card, 'span', 'ca-review-help', 'Analyze both sides to see accuracy, game ratings and key moves.');
      const scan = document.createElement('button');
      scan.id = 'ca-accuracy-scan';
      scan.type = 'button';
      scan.className = 'ca-review-primary';
      scan.disabled = gameScanActive && gameScanSource !== 'stockfish';
      scan.textContent = scan.disabled ? 'Waiting for Neural scan' :
        gameScanActive ? `Stop scan · ${gameScanQueue.length} left` : 'Analyze game';
      card.appendChild(scan);
    } else {
      if (settings.analysisShowGraph !== false && reviewView === 'summary') {
        const plot = reviewElement(card, 'div', 'ca-review-plot');
        plot.appendChild(buildEvalGraphSVG({sfSummary:summary, activePly, review}));
      }
      const scores = document.createElement('div');
      scores.id = 'ca-sf-accuracy-metrics';
      scores.className = 'ca-review-grid ca-review-scores';
      reviewElement(scores, 'strong', '', 'Accuracy');
      const player = gameSource === 'live' ? detectPlayerColor() : null;
      for (const side of ['white', 'black']) {
        const cell = document.createElement('div');
        cell.className = 'ca-accuracy-side';
        const name = side === 'white' ? 'White' : 'Black';
        const value = summary[side + 'Accuracy'];
        const label = document.createElement('span');
        const user = gameHeaders[name];
        label.textContent = side === player ? name + ' (You)' : name;
        label.title = user || name;
        const score = document.createElement('strong');
        score.id = 'ca-accuracy-' + side;
        score.textContent = value == null ? '—' : value + '%';
        cell.appendChild(label);
        cell.appendChild(score);
        scores.appendChild(cell);
      }
      card.appendChild(scores);
      const rating = reviewElement(card, 'div', 'ca-review-grid ca-review-rating');
      reviewElement(rating, 'strong', '', 'Game rating');
      for (const side of ['white','black']) {
        reviewElement(rating,'b','',partial || !review[side] ? '—' : '~' + review[side]);
      }
      rating.title = 'Chessio game-quality scale: 400 + 2000 × (accuracy / 100)³, rounded to 50. This is an uncalibrated estimate for one game.';
      reviewElement(card, 'span', 'ca-review-help', 'Estimated from accuracy · Tap a count to review.' +
        (!partial && (!review.white || !review.black) ? ' Needs 10 non-book moves per side outside forced mates.' : ''));
      const table = reviewElement(card, 'div', 'ca-review-table');
      for (const row of review.rows) {
        const line = reviewElement(table, 'div', 'ca-review-grid ca-review-category');
        line.title = row.hint;
        const label = reviewElement(line, 'span', 'ca-review-name');
        reviewBadge(label, row);
        reviewElement(label, 'span', '', row.label);
        for (const side of ['white','black']) {
          const count = row[side].length;
          const btn = reviewElement(line, count ? 'button' : 'span', 'ca-review-count', String(count));
          if (count) {
            btn.style.setProperty('--mark', row.color);
            btn.dataset.reviewSteps = row[side].join(',');
            btn.setAttribute('aria-label', 'Review ' + side + ' ' + row.label + ' moves, ' + count);
          }
        }
      }
      const start = reviewElement(card,'button','ca-review-primary','Start review  →');
      start.dataset.reviewSteps = summary.analyzedMoves.map(m => m.ply).join(',');
    }
    const explore = reviewElement(card,'button','ca-review-link','Explore board & tools');
    explore.id = 'ca-review-explore';
    panel.appendChild(card);
  }

  function refreshAnalysisPanel(shadowRoot) {
    if (!shadowRoot) return;
    refreshGameOverBanner(shadowRoot);

    const panel = shadowRoot.getElementById('ca-analysis-panel');
    if (!panel) return;

    const settings = getSettings();
    const anApi = analysisApi();
    if (!settings.advancedAnalysis || settings.puzzleMode || !anApi) {
      panel.dataset.reviewView = 'board';
      panel.classList.add('ca-hidden');
      panel.textContent = '';
      refreshCoachPanel(shadowRoot);
      return;
    }

    panel.classList.remove('ca-hidden');
    panel.textContent = '';

    const activeFen = getActiveAnalysisFEN() || (chessApi() ? chessApi().START_FEN : null);
    const completion = gameSource === 'live' ? detectGameCompletion(lastFEN || activeFen) : { ended: false };
    const activePly = gameCursor >= 0 ? gameCursor : gameMoves.length;
    const historyUpToPly = gameMoves.slice(0, activePly);
    const ins = activeFen ? anApi.analyzePositionalInsights(activeFen, historyUpToPly) : null;

    // 1. Subhead: Opening / Phase tag + Deep / Scan / I/O / Live / Exit controls
    const headRow = document.createElement('div');
    headRow.className = 'ca-analysis-phase-row';

    const openingTag = document.createElement('span');
    openingTag.className = 'ca-analysis-opening-tag';
    openingTag.id = 'ca-analysis-phase-label';
    if (ins) {
      const opText = ins.opening ? `${ins.opening.eco} ${ins.opening.name}` : (ins.endgameType || ins.phaseLabel);
      openingTag.textContent = ins.opening ? `${opText} · ${ins.phaseLabel}` : opText;
      openingTag.title = openingTag.textContent;
    } else {
      openingTag.textContent = 'Advanced Analysis';
    }

    const headBtns = document.createElement('div');
    headBtns.className = 'ca-training-actions';
    const curMode = normalizeEngineMode(settings.engineMode);
    const deepBtn = document.createElement('button');
    deepBtn.type = 'button';
    deepBtn.className = `ca-mini-action${analysisDeepPending ? ' ca-active' : ''}`;
    deepBtn.id = 'ca-an-deep-btn';
    deepBtn.textContent = `Deep D${settings.analysisDeepDepth || 22}`;
    deepBtn.disabled = curMode === 'neural';
    deepBtn.title = curMode === 'neural'
      ? 'Deep D20–D24 uses Stockfish — switch to Engine Mode to run Stockfish depth search'
      : 'Run deeper Stockfish evaluation on this position';
    headBtns.appendChild(deepBtn);

    const scanBtn = document.createElement('button');
    scanBtn.type = 'button';
    scanBtn.className = `ca-mini-action${gameScanActive ? ' ca-active' : ''}`;
    scanBtn.id = 'ca-an-scan-btn';
    scanBtn.textContent = gameScanActive ? `Stop (${gameScanQueue.length})` : 'Scan';
    scanBtn.title = curMode === 'neural'
      ? 'Evaluate uncached game moves sequentially with Chessio Neural'
      : 'Evaluate uncached game moves with Stockfish to populate Eval Graph & ACPL';
    headBtns.appendChild(scanBtn);

    const ioBtn = document.createElement('button');
    ioBtn.type = 'button';
    ioBtn.className = `ca-mini-action${analysisIoOpen ? ' ca-active' : ''}`;
    ioBtn.id = 'ca-an-io-btn';
    ioBtn.textContent = 'PGN/FEN';
    headBtns.appendChild(ioBtn);

    if (gameMoves.length > 0 && libraryApi()) {
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'ca-mini-action';
      saveBtn.id = 'ca-an-save-btn';
      saveBtn.textContent = 'Save';
      saveBtn.title = 'Save game to local Game Library';
      headBtns.appendChild(saveBtn);
    }

    if (isViewingDetachedAnalysis()) {
      const liveBtn = document.createElement('button');
      liveBtn.type = 'button';
      liveBtn.className = 'ca-mini-action ca-active';
      liveBtn.id = 'ca-an-live-btn';
      liveBtn.textContent = 'Live';
      liveBtn.title = 'Return to live game position';
      headBtns.appendChild(liveBtn);
    }

    const exitBtn = document.createElement('button');
    exitBtn.type = 'button';
    exitBtn.className = 'ca-mini-action';
    exitBtn.id = 'ca-an-exit-btn';
    exitBtn.textContent = '← Exit';
    exitBtn.title = 'Exit Analysis workspace and return to Live Engine';
    headBtns.appendChild(exitBtn);

    headRow.appendChild(openingTag);
    headRow.appendChild(headBtns);
    panel.appendChild(headRow);

    // 2. Collapsible PGN / FEN Import & Export Box
    if (analysisIoOpen) {
      const ioBox = document.createElement('div');
      ioBox.className = 'ca-analysis-io';
      ioBox.id = 'ca-analysis-io-box';

      const ta = document.createElement('textarea');
      ta.className = 'ca-textarea-input';
      ta.id = 'ca-analysis-io-input';
      ta.placeholder = 'Paste PGN or FEN to analyze move-by-move…';
      ioBox.appendChild(ta);

      const ioActions = document.createElement('div');
      ioActions.className = 'ca-training-actions';
      for (const b of [
        { id: 'ca-an-load-pgn', text: 'Load PGN', active: true },
        { id: 'ca-an-load-fen', text: 'Load FEN' },
        { id: 'ca-an-copy-pgn', text: 'Copy PGN' },
        { id: 'ca-an-copy-fen', text: 'Copy FEN' },
      ]) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `ca-mini-action${b.active ? ' ca-active' : ''}`;
        btn.id = b.id;
        btn.textContent = b.text;
        ioActions.appendChild(btn);
      }

      const fileLbl = document.createElement('label');
      fileLbl.className = 'ca-mini-action ca-file-label';
      fileLbl.title = 'Import .pgn or .txt file from disk';
      const fileTxt = document.createElement('span');
      fileTxt.textContent = 'Import File';
      const fileInp = document.createElement('input');
      fileInp.type = 'file';
      fileInp.id = 'ca-an-pgn-file';
      fileInp.className = 'ca-file-input-hidden';
      fileInp.accept = '.pgn,.txt';
      fileLbl.appendChild(fileTxt);
      fileLbl.appendChild(fileInp);
      ioActions.appendChild(fileLbl);

      ioBox.appendChild(ioActions);

      if (multiGameImports && multiGameImports.length > 1) {
        const mgWrap = document.createElement('div');
        mgWrap.className = 'ca-multi-game-list';
        mgWrap.id = 'ca-multi-game-list';
        multiGameImports.forEach((gm, gIdx) => {
          const mb = document.createElement('button');
          mb.type = 'button';
          mb.className = 'ca-coach-moment-btn';
          mb.dataset.anMultigame = String(gIdx);
          const l = document.createElement('span');
          l.textContent = `${gIdx + 1}. ${gm.title || 'Game'} · ${gm.moves.length} plies`;
          const r = document.createElement('span');
          r.textContent = 'Load';
          mb.appendChild(l);
          mb.appendChild(r);
          mgWrap.appendChild(mb);
        });
        ioBox.appendChild(mgWrap);
      }
      panel.appendChild(ioBox);
    }

    // 3. Navigation & Variation Controls
    const navRow = document.createElement('div');
    navRow.className = 'ca-analysis-nav';

    const navBtns = document.createElement('div');
    navBtns.className = 'ca-training-actions';
    for (const n of [
      { id: 'ca-an-first', text: '|<' },
      { id: 'ca-an-prev', text: '◀' },
      { id: 'ca-an-next', text: '▶' },
      { id: 'ca-an-last', text: '>|' },
      { id: 'ca-an-step-pv', text: '+PV' },
    ]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ca-mini-action';
      btn.id = n.id;
      btn.textContent = n.text;
      navBtns.appendChild(btn);
    }

    if (variationExplorer && !variationExplorer.isAtAnchor()) {
      const resetVarBtn = document.createElement('button');
      resetVarBtn.type = 'button';
      resetVarBtn.className = 'ca-mini-action ca-active';
      resetVarBtn.id = 'ca-an-reset-var';
      resetVarBtn.textContent = 'Reset Var';
      navBtns.appendChild(resetVarBtn);
    }

    const posStatus = document.createElement('span');
    posStatus.className = 'ca-analysis-nav-pos';
    posStatus.id = 'ca-an-pos-label';
    if (variationExplorer && !variationExplorer.isAtAnchor()) {
      const vSans = variationExplorer.getLineMoves().slice(0, variationExplorer.getCursor()).map((m) => m.san);
      posStatus.textContent = `Var: ${vSans.slice(-3).join(' ')}`;
    } else {
      posStatus.textContent = `Ply ${activePly}/${gameMoves.length}`;
    }

    navRow.appendChild(navBtns);
    navRow.appendChild(posStatus);
    panel.appendChild(navRow);
    const practice = reviewElement(panel, 'div', 'ca-accuracy-row ca-local-practice');
    if (gameSource === 'live') {
      reviewElement(practice, 'span', '', 'Auto Play · local practice only');
      reviewElement(practice, 'button', 'ca-mini-action', 'New practice board').id = 'ca-new-practice';
    } else {
      reviewElement(practice, 'span', '', localPlay ? 'Local practice · ' + localPlay.count + '/40' : 'Local practice · both sides');
      const play = reviewElement(practice, 'button', 'ca-mini-action' + (localPlay ? ' ca-active' : ''), localPlay ? 'Stop Auto Play' : 'Auto Play');
      play.id = 'ca-local-play';
      play.title = 'Play up to 40 half-moves on this local variation using the selected mode';
      play.setAttribute('aria-pressed', String(!!localPlay));
      play.disabled = !localPlay && (gameScanActive || analysisIoOpen || !!anApi.resolveTerminalScore(activeFen));
    }

    // 4. Compute Separate Source-Strict Summaries (Stockfish vs Chessio Neural)
    const cache = getEvalCache();
    const nCache = getNeuralCache();
    const nFilter = getActiveNeuralFilter(settings);
    const startFen = gameStartFen || (chessApi() ? chessApi().START_FEN : activeFen);
    const sfSummary = anApi.computeGameSummary(
      startFen,
      gameMoves,
      (f) => {
        const hit = cache ? cache.getByFenAny(f) : null;
        return hit ? hit.result : null;
      },
      { requireExplicitSource: true }
    );
    const review = gameMoves.length && (completion.ended || gameSource === 'pgn' || lastLiveEnded)
      ? anApi.reviewGame(startFen, sfSummary) : null;
    const current = sfSummary.analyzedMoves[activePly - 1];
    const mark = review?.byPly.get(activePly);
    const step = reviewSteps.indexOf(activePly);
    if (reviewView === 'guided' && (!mark || step < 0 || variationExplorer)) reviewView = 'board';
    const emptyReview = !review && completion.ended && !analysisIoOpen && reviewView === 'summary';
    const view = emptyReview ? 'empty' : review && !analysisIoOpen ? reviewView : 'board';
    panel.dataset.reviewView = view;
    if (emptyReview) {
      const welcome = reviewElement(panel, 'div', 'ca-empty-review');
      reviewElement(welcome, 'strong', '', 'Ready to review?');
      reviewElement(welcome, 'span', 'ca-finish-note', 'Only the final position is available. Paste the game below or open a saved game.');
      const actions = reviewElement(welcome, 'div', 'ca-gameover-banner-actions');
      reviewElement(actions,'button','ca-mini-action','Import file').id = 'ca-empty-import';
      reviewElement(actions,'button','ca-mini-action','Saved games').id = 'ca-empty-history';
      reviewElement(actions,'button','ca-mini-action','Explore position').id = 'ca-review-explore';
    }
    if (review && view === 'summary') {
      renderMatchAccuracy(panel, sfSummary, review, activePly, settings);
    } else if (review) {
      const strip = reviewElement(panel,'div','ca-review-strip');
      const back = reviewElement(strip,'button','ca-review-link','← Game review');
      back.id = 'ca-review-back';
      if (mark && !variationExplorer) {
        const info = reviewElement(strip,'div','ca-review-name');
        reviewBadge(info, mark);
        reviewElement(info,'strong','',current.fullmove + (current.color === 'white' ? '. ' : '… ') + current.san + ' · ' + mark.label);
        reviewElement(strip,'span','ca-review-help',mark.hint +
          (current.bestSanBefore && current.bestMoveBefore !== current.uci ? ' Stockfish preferred ' + current.bestSanBefore + '.' : ''));
      }
      if (view === 'guided') {
        const nav = reviewElement(strip,'div','ca-accuracy-row');
        const prev = reviewElement(nav,'button','ca-review-link','← Previous');
        prev.disabled = step === 0;
        prev.dataset.anPly = String(reviewSteps[Math.max(0,step-1)]);
        reviewElement(nav,'span','', (step+1) + ' of ' + reviewSteps.length);
        const next = reviewElement(nav,'button','ca-review-primary',step+1 < reviewSteps.length ? 'Next →' : 'Finish');
        if (step+1 < reviewSteps.length) next.dataset.anPly = String(reviewSteps[step+1]);
        else next.id = 'ca-review-finish';
        reviewElement(strip,'button','ca-review-link','Explore board & tools').id = 'ca-review-explore';
      }
    }
    const neuralSummary = (typeof anApi.computeNeuralGameSummary === 'function')
      ? anApi.computeNeuralGameSummary(
          startFen,
          gameMoves,
          (f) => {
            const hit = nCache ? nCache.getByFenAny(f, { modelHash: nFilter.modelHash, engineSource: nFilter.engineSource }) : null;
            return hit ? hit.result : null;
          },
          { engineSource: nFilter.engineSource, modelHash: nFilter.modelHash }
        )
      : null;

    const rawGraphPref = settings.analysisGraphSource || 'active';
    const displayGraphMode = rawGraphPref === 'active'
      ? (curMode === 'neural'
          ? 'chessio-neural'
          : (sfSummary.evaluatedPlies === 0 && neuralSummary && neuralSummary.evaluatedPlies > 0
              ? 'chessio-neural'
              : 'stockfish'))
      : (rawGraphPref === 'neural' ? 'chessio-neural' : rawGraphPref);

    const activeTimelineSummary = (displayGraphMode === 'chessio-neural' && neuralSummary)
      ? neuralSummary
      : (displayGraphMode === 'both'
          ? (curMode === 'neural' && neuralSummary ? neuralSummary : sfSummary)
          : sfSummary);

    if (settings.analysisShowGraph !== false && gameMoves.length > 0) {
      const gWrap = document.createElement('div');
      gWrap.className = 'ca-eval-graph-wrap';
      gWrap.id = 'ca-analysis-graph';

      const gHead = document.createElement('div');
      gHead.className = 'ca-graph-head-row';
      const gBtns = document.createElement('div');
      gBtns.className = 'ca-training-actions';
      for (const opt of [
        { id: 'active', label: 'Active' },
        { id: 'stockfish', label: 'Stockfish' },
        { id: 'neural', label: 'Neural' },
        { id: 'both', label: 'Both' },
      ]) {
        const sb = document.createElement('button');
        sb.type = 'button';
        sb.className = `ca-mini-action${rawGraphPref === opt.id ? ' ca-active' : ''}`;
        sb.dataset.anGraphSource = opt.id;
        sb.textContent = opt.label;
        gBtns.appendChild(sb);
      }
      gHead.appendChild(gBtns);
      gWrap.appendChild(gHead);

      gWrap.appendChild(buildEvalGraphSVG({
        sfSummary,
        neuralSummary,
        displayMode: displayGraphMode,
        activePly,
      }));

      const legend = document.createElement('div');
      legend.className = 'ca-eval-graph-legend';
      legend.id = 'ca-eval-graph-legend';
      if (displayGraphMode === 'stockfish' || displayGraphMode === 'both') {
        const item = document.createElement('span');
        item.className = 'ca-legend-item';
        item.dataset.legendSource = 'stockfish';
        const sw = document.createElement('span');
        sw.className = 'ca-legend-swatch ca-swatch-sf';
        const lbl = document.createElement('span');
        lbl.textContent = `Stockfish (${sfSummary.evaluatedPlies}/${sfSummary.totalPlies})`;
        item.appendChild(sw);
        item.appendChild(lbl);
        legend.appendChild(item);
      }
      if ((displayGraphMode === 'chessio-neural' || displayGraphMode === 'both') && neuralSummary) {
        const item = document.createElement('span');
        item.className = 'ca-legend-item';
        item.dataset.legendSource = neuralSummary.engineSource || 'chessio-neural';
        const sw = document.createElement('span');
        sw.className = 'ca-legend-swatch ca-swatch-neural';
        const lbl = document.createElement('span');
        const verTag = neuralSummary.modelVersion ? ` ${neuralSummary.modelVersion}` : '';
        lbl.textContent = `${neuralSummary.engineLabel || 'Chessio Neural'}${verTag} (${neuralSummary.evaluatedPlies}/${neuralSummary.totalPlies})`;
        item.appendChild(sw);
        item.appendChild(lbl);
        legend.appendChild(item);
      }
      if (legacySnapshotCache && Object.keys(legacySnapshotCache).length > 0) {
        const item = document.createElement('span');
        item.className = 'ca-legend-item';
        item.dataset.legendSource = 'unknown';
        const sw = document.createElement('span');
        sw.className = 'ca-legend-swatch ca-swatch-legacy';
        const lbl = document.createElement('span');
        lbl.textContent = `Legacy Unknown (${Object.keys(legacySnapshotCache).length})`;
        item.appendChild(sw);
        item.appendChild(lbl);
        legend.appendChild(item);
      }
      gWrap.appendChild(legend);
      panel.appendChild(gWrap);
    }

    // 5. Two-Column Structured Move Timeline (White | Black per move number)
    if (gameMoves.length > 0) {
      const mvWrap = document.createElement('div');
      mvWrap.className = 'ca-tl-grid';
      mvWrap.id = 'ca-analysis-moves';
      const timelineSrcLabel = activeTimelineSummary.engineLabel
        || (activeTimelineSummary.engineSource === 'stockfish' ? 'Stockfish' : 'Chessio Neural');

      const makeMoveBtn = (mv) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'ca-move-chip';
        chip.dataset.anPly = String(mv.ply);
        chip.dataset.evalSource = activeTimelineSummary.engineSource || 'unknown';
        if (mv.ply === activePly && (!variationExplorer || variationExplorer.isAtAnchor())) {
          chip.classList.add('ca-active');
        }
        if (mv.classification) {
          if (mv.classification.key === 'best') chip.classList.add('ca-q-best');
          else if (mv.classification.key === 'inaccuracy') chip.classList.add('ca-q-inaccuracy');
          else if (mv.classification.key === 'mistake') chip.classList.add('ca-q-mistake');
          else if (mv.classification.key === 'blunder') chip.classList.add('ca-q-blunder');
        }
        const rawMv = gameMoves[mv.ply - 1] || {};
        const reviewMark = activeTimelineSummary === sfSummary && review?.byPly.get(mv.ply);
        const sym = !reviewMark && mv.classification && mv.classification.symbol && mv.classification.key !== 'best'
          ? mv.classification.symbol
          : '';
        const sanSpan = document.createElement('span');
        sanSpan.textContent = `${mv.san}${sym}`;
        chip.appendChild(sanSpan);
        if (reviewMark) reviewBadge(chip, reviewMark);

        const tags = [];
        if (rawMv.promo || mv.san.includes('=')) tags.push('Promo');
        else if (mv.san.includes('#')) tags.push('#');
        else if (mv.san.includes('+')) tags.push('+');
        else if (rawMv.captured || mv.san.includes('x')) tags.push('×');
        if (rawMv.variations && rawMv.variations.length > 0) tags.push('Alt');
        if (!reviewMark && tags.length > 0) {
          const tEl = document.createElement('span');
          tEl.className = 'ca-tl-move-tag';
          tEl.textContent = tags.join('');
          chip.appendChild(tEl);
        }

        chip.title = mv.classification
          ? `${mv.san} [${timelineSrcLabel}]: ${mv.classification.label} (−${mv.classification.cpLoss} cp${mv.bestSanBefore ? `, best ${mv.bestSanBefore}` : ''})`
          : mv.san;
        if (reviewMark) chip.title = mv.san + ' · ' + reviewMark.label + ' · ' + reviewMark.hint;
        return chip;
      };

      const rows = [];
      for (const mv of activeTimelineSummary.analyzedMoves) {
        const lastRow = rows[rows.length - 1];
        if (mv.color === 'white' || !lastRow || lastRow.black || lastRow.fullmove !== mv.fullmove) {
          rows.push({ fullmove: mv.fullmove, white: mv.color === 'white' ? mv : null, black: mv.color === 'black' ? mv : null });
        } else {
          lastRow.black = mv;
        }
      }

      for (const r of rows) {
        const rowEl = document.createElement('div');
        rowEl.className = 'ca-tl-row';

        const numEl = document.createElement('span');
        numEl.className = 'ca-tl-num';
        numEl.textContent = `${r.fullmove}.`;
        rowEl.appendChild(numEl);

        if (r.white) {
          rowEl.appendChild(makeMoveBtn(r.white));
        } else {
          const sp = document.createElement('span');
          sp.className = 'ca-tl-empty-slot';
          sp.textContent = '…';
          rowEl.appendChild(sp);
        }

        if (r.black) {
          rowEl.appendChild(makeMoveBtn(r.black));
        } else {
          const sp = document.createElement('span');
          sp.className = 'ca-tl-empty-slot';
          sp.textContent = '';
          rowEl.appendChild(sp);
        }

        mvWrap.appendChild(rowEl);
      }
      panel.appendChild(mvWrap);

      // Show imported PGN alternative variations on active ply if available
      const curRawMove = activePly > 0 ? gameMoves[activePly - 1] : null;
      if (curRawMove && Array.isArray(curRawMove.variations) && curRawMove.variations.length > 0 && (!variationExplorer || variationExplorer.isAtAnchor())) {
        const varRow = document.createElement('div');
        varRow.className = 'ca-training-actions';
        curRawMove.variations.slice(0, 3).forEach((v, vIdx) => {
          const firstSan = (v.moves && v.moves[0]?.san) || v.raw?.slice(0, 14) || `Var ${vIdx + 1}`;
          const vb = document.createElement('button');
          vb.type = 'button';
          vb.className = 'ca-mini-action';
          vb.dataset.anVarIdx = String(vIdx);
          vb.textContent = `PGN Alt: ${firstSan}`;
          vb.title = v.raw || firstSan;
          varRow.appendChild(vb);
        });
        panel.appendChild(varRow);
      }
    } else {
      const emptyBox = document.createElement('div');
      emptyBox.className = 'ca-analysis-empty';
      emptyBox.id = 'ca-analysis-empty-state';
      if (gameSource === 'fen') {
        emptyBox.textContent = 'This practice board is separate from the game. Choose Live to return.';
      } else if (completion.ended || gameExtractionStatus === 'unavailable') {
        emptyBox.textContent = 'Move history is unavailable. Paste the game below for a full review.';
      } else {
        emptyBox.textContent = 'Play a move or paste a game below to get started.';
      }
      panel.appendChild(emptyBox);
    }

    if (completion.ended && gameMoves.length > 0) {
      const doneNote = document.createElement('div');
      doneNote.className = 'ca-insight-compare';
      doneNote.id = 'ca-analysis-complete-note';
      const evalParts = [];
      if (sfSummary.evaluatedPlies > 0 || curMode !== 'neural') {
        evalParts.push(`Stockfish ${sfSummary.evaluatedPlies}/${sfSummary.totalPlies}`);
      }
      if (neuralSummary && (neuralSummary.evaluatedPlies > 0 || curMode === 'neural')) {
        evalParts.push(`Neural ${neuralSummary.evaluatedPlies}/${neuralSummary.totalPlies}`);
      }
      doneNote.textContent = `${completion.label || 'Completed Game'} · ${gameMoves.length} plies (${evalParts.join(' · ')})`;
      panel.appendChild(doneNote);
    }

    // 6. Opening / Endgame Insights, Source-Strict Accuracy / Neural Avg Δ & Variation Comparison
    if (settings.analysisShowInsights !== false && ins) {
      const insBox = document.createElement('div');
      insBox.className = 'ca-analysis-insights';
      insBox.id = 'ca-analysis-insights';

      for (const line of ins.insights) {
        const p = document.createElement('div');
        p.className = 'ca-insight-line';
        p.textContent = line;
        insBox.appendChild(p);
      }

      if (!panel.querySelector('#ca-match-accuracy') &&
          (displayGraphMode === 'stockfish' || displayGraphMode === 'both') &&
          sfSummary.evaluatedPlies > 0 &&
          (sfSummary.whiteAccuracy != null || sfSummary.blackAccuracy != null)) {
        const met = document.createElement('div');
        met.className = 'ca-analysis-metrics';
        met.id = 'ca-sf-accuracy-metrics';
        const wText = sfSummary.whiteAccuracy != null ? `SF W ${sfSummary.whiteAccuracy}% (${sfSummary.whiteACPL} ACPL)` : 'SF W —';
        const bText = sfSummary.blackAccuracy != null ? `SF B ${sfSummary.blackAccuracy}% (${sfSummary.blackACPL} ACPL)` : 'SF B —';
        const wEl = document.createElement('span');
        wEl.textContent = wText;
        const bEl = document.createElement('span');
        bEl.textContent = bText;
        met.appendChild(wEl);
        met.appendChild(bEl);
        insBox.appendChild(met);
      }

      if ((displayGraphMode === 'chessio-neural' || displayGraphMode === 'both') &&
          neuralSummary &&
          neuralSummary.evaluatedPlies > 0) {
        const nMet = document.createElement('div');
        nMet.className = 'ca-analysis-metrics';
        nMet.id = 'ca-neural-loss-metrics';
        const nwText = `Neural Avg Δ: W ${neuralSummary.neuralWhiteAvgLossCp != null ? `${neuralSummary.neuralWhiteAvgLossCp}cp` : '—'}`;
        const nbText = `B ${neuralSummary.neuralBlackAvgLossCp != null ? `${neuralSummary.neuralBlackAvgLossCp}cp` : '—'} (non-ACPL)`;
        const nwEl = document.createElement('span');
        nwEl.textContent = nwText;
        const nbEl = document.createElement('span');
        nbEl.textContent = nbText;
        nMet.appendChild(nwEl);
        nMet.appendChild(nbEl);
        insBox.appendChild(nMet);
      }

      if (legacySnapshotCache && activeFen) {
        const legKey = anApi.positionCoreKey(activeFen).replace(/\s+/g, '|');
        const legHit = legacySnapshotCache[legKey];
        if (legHit) {
          const legNote = document.createElement('div');
          legNote.className = 'ca-insight-line';
          legNote.id = 'ca-legacy-unknown-note';
          const legScoreTxt = legHit.lines?.[0]?.score ? anApi.formatEvalText(legHit.lines[0].score) : '—';
          legNote.textContent = `Legacy snapshot (Unknown source · depth ${legHit.depth ?? '?'}): ${legHit.bestMove || '—'} (${legScoreTxt})`;
          insBox.appendChild(legNote);
        }
      }

      if (variationExplorer && !variationExplorer.isAtAnchor()) {
        let aScore = null;
        let eScore = null;
        let cmpLabel = 'Stockfish';
        if (curMode === 'neural' && nCache) {
          cmpLabel = 'Chessio Neural';
          const aHitN = nCache.getByFenAny(variationExplorer.anchorFen, { modelHash: nFilter.modelHash });
          const eHitN = nCache.getByFenAny(activeFen, { modelHash: nFilter.modelHash });
          const curN = lookupActiveNeuralForFen(activeFen, settings);
          aScore = aHitN?.result?.whiteScore || aHitN?.result?.lines?.[0]?.score || null;
          eScore = eHitN?.result?.whiteScore || eHitN?.result?.lines?.[0]?.score || curN?.whiteScore || null;
        } else {
          const aHit = cache ? cache.getByFenAny(variationExplorer.anchorFen) : null;
          const eHit = cache ? cache.getByFenAny(activeFen) : null;
          aScore = aHit?.result?.lines?.[0]?.score || null;
          eScore = eHit?.result?.lines?.[0]?.score || (lastRawLines?.[0]?.score || null);
        }
        const cmp = anApi.comparePositions(
          variationExplorer.anchorFen,
          aScore,
          activeFen,
          eScore,
          variationExplorer.currentNode()?.san || ''
        );
        if (cmp) {
          const cmpEl = document.createElement('div');
          cmpEl.className = 'ca-insight-compare';
          cmpEl.id = 'ca-analysis-compare';
          cmpEl.textContent = `${cmpLabel} vs Anchor (${cmp.anchorEvalText} → ${cmp.exploredEvalText}): ${cmp.summary}`;
          insBox.appendChild(cmpEl);
        }
      }

      panel.appendChild(insBox);
    }

    refreshCoachPanel(shadowRoot);
  }

  function refreshCoachPanel(shadowRoot) {
    if (!shadowRoot) return;
    const coachPanel = shadowRoot.getElementById('ca-coach-panel');
    if (!coachPanel) return;

    const cApi = coachApi();
    const chess = chessApi();
    const settings = getSettings();
    const shouldShow = (settings.aiCoachEnabled !== false || !!settings.coachModeEnabled) && !settings.puzzleMode;
    if (!shouldShow || !cApi || !chess) {
      coachPanel.classList.add('ca-hidden');
      coachPanel.textContent = '';
      return;
    }

    const existingDraft = shadowRoot.getElementById('ca-coach-reason-input')?.value || '';
    const activeFen = getActiveAnalysisFEN() || lastFEN || chess.START_FEN;
    const activePly = gameCursor >= 0 ? gameCursor : gameMoves.length;
    const curMode = normalizeEngineMode(settings.engineMode);
    const cache = getEvalCache();
    const nCache = getNeuralCache();
    const nFilter = getActiveNeuralFilter(settings);
    const startFen = gameStartFen || chess.START_FEN;
    const anApi = analysisApi();
    const summary = (anApi && gameMoves.length > 0)
      ? (curMode === 'neural' && typeof anApi.computeNeuralGameSummary === 'function'
          ? anApi.computeNeuralGameSummary(startFen, gameMoves, (f) => {
              const hit = nCache ? nCache.getByFenAny(f, { modelHash: nFilter.modelHash }) : null;
              return hit ? hit.result : null;
            })
          : anApi.computeGameSummary(startFen, gameMoves, (f) => {
              const hit = cache ? cache.getByFenAny(f) : null;
              return hit ? hit.result : null;
            }, { requireExplicitSource: true }))
      : null;

    coachPanel.classList.remove('ca-hidden');
    coachPanel.textContent = '';

    renderCoachCard(coachPanel, shadowRoot, {
      activeFen,
      activePly,
      summary,
      settings,
      cache,
      nCache,
      nFilter,
      curMode,
      startFen,
      activePlayerColor: detectPlayerColor(),
      draftReasoning: existingDraft,
    });
  }

  function renderCoachCard(panel, shadowRoot, ctx) {
    const cApi = coachApi();
    const chess = chessApi();
    const settings = ctx.settings || getSettings();
    const coachEnabled = settings.aiCoachEnabled !== false;
    const qaEnabled = !!settings.coachModeEnabled;
    if (!cApi || !chess || (!coachEnabled && !qaEnabled)) return;

    const { activeFen, activePly, summary, cache, nCache, nFilter, curMode, startFen, activePlayerColor, draftReasoning } = ctx;
    const isNeuralCoach = curMode === 'neural';
    const coachEngineSource = isNeuralCoach ? nFilter.engineSource : (curMode === 'human' ? 'human' : 'stockfish');

    let activeLines = null;
    let activeNeuralCtx = null;
    let moveCtx = null;

    if (isNeuralCoach) {
      activeNeuralCtx = lookupActiveNeuralForFen(activeFen, settings);
      activeLines = (activeNeuralCtx && Array.isArray(activeNeuralCtx.lines)) ? activeNeuralCtx.lines : null;

      if (variationExplorer && !variationExplorer.isAtAnchor()) {
        const vc = variationExplorer.getCursor();
        const vMoves = variationExplorer.getLineMoves();
        const curNode = vMoves[vc - 1];
        if (curNode) {
          const fenBefore = vc <= 1 ? variationExplorer.anchorFen : (vMoves[vc - 2]?.fen || variationExplorer.anchorFen);
          const beforeHit = nCache ? nCache.getByFenAny(fenBefore, { modelHash: nFilter.modelHash }) : null;
          const afterHit = nCache ? nCache.getByFenAny(activeFen, { modelHash: nFilter.modelHash }) : null;
          const afterRes = activeNeuralCtx || (afterHit ? afterHit.result : null);
          moveCtx = {
            fenBefore,
            uciOrSan: curNode.uci || curNode.san,
            san: curNode.san,
            beforeRes: beforeHit ? beforeHit.result : null,
            afterRes,
          };
        }
      } else if (activePly > 0 && gameMoves[activePly - 1]) {
        const mv = gameMoves[activePly - 1];
        const beforeHit = nCache ? nCache.getByFenAny(mv.fenBefore, { modelHash: nFilter.modelHash }) : null;
        const afterHit = nCache ? nCache.getByFenAny(mv.fenAfter, { modelHash: nFilter.modelHash }) : null;
        const afterRes = activeNeuralCtx || (afterHit ? afterHit.result : null);
        moveCtx = {
          fenBefore: mv.fenBefore,
          uciOrSan: mv.uci || mv.san,
          san: mv.san,
          beforeRes: beforeHit ? beforeHit.result : null,
          afterRes,
        };
      }
    } else {
      const activeMatchesLast = lastRawLines && lastRawLines.length > 0 &&
        (!lastAnalyzedFEN || fenPositionKey(lastAnalyzedFEN) === fenPositionKey(activeFen));
      const activeCacheHit = cache ? cache.getByFenAny(activeFen) : null;
      activeLines = activeMatchesLast ? lastRawLines : (activeCacheHit?.result?.lines || null);

      if (variationExplorer && !variationExplorer.isAtAnchor()) {
        const vc = variationExplorer.getCursor();
        const vMoves = variationExplorer.getLineMoves();
        const curNode = vMoves[vc - 1];
        if (curNode) {
          const fenBefore = vc <= 1 ? variationExplorer.anchorFen : (vMoves[vc - 2]?.fen || variationExplorer.anchorFen);
          const beforeRes = cache ? cache.getByFenAny(fenBefore)?.result : null;
          const afterRes = activeLines ? { lines: activeLines } : (cache ? cache.getByFenAny(activeFen)?.result : null);
          moveCtx = { fenBefore, uciOrSan: curNode.uci || curNode.san, san: curNode.san, beforeRes, afterRes };
        }
      } else if (activePly > 0 && gameMoves[activePly - 1]) {
        const mv = gameMoves[activePly - 1];
        const beforeRes = cache ? cache.getByFenAny(mv.fenBefore)?.result : null;
        const afterRes = activeLines ? { lines: activeLines } : (cache ? cache.getByFenAny(mv.fenAfter)?.result : null);
        moveCtx = { fenBefore: mv.fenBefore, uciOrSan: mv.uci || mv.san, san: mv.san, beforeRes, afterRes };
      }
    }

    let resolvedAction = coachActionMode;
    if (resolvedAction === 'auto') {
      const isForcedSingle = !!(moveCtx && moveCtx.fenBefore && chess.generateLegalMoves(moveCtx.fenBefore).length === 1);
      resolvedAction = (moveCtx && (moveCtx.beforeRes || isForcedSingle)) ? 'move' : 'position';
    }
    if (resolvedAction === 'move' && !moveCtx) resolvedAction = 'position';

    const level = settings.learningLevel || 'intermediate';
    const detail = settings.explanationDetail || 'concise';
    const cCache = getCoachCache();

    const sigLines = (arr) => (Array.isArray(arr) && arr[0])
      ? `${arr.length}:${arr[0].pv?.[0] || ''}:${arr[0].depth || 0}:${arr[0].score?.value ?? ''}`
      : 'none';

    const activeModelHash = isNeuralCoach ? (activeNeuralCtx?.modelHash || moveCtx?.afterRes?.modelHash || nFilter.modelHash) : null;
    const activeModelVersion = isNeuralCoach ? (activeNeuralCtx?.modelVersion || moveCtx?.afterRes?.modelVersion || nFilter.modelVersion) : null;
    const coachSrcMeta = {
      engineSource: coachEngineSource,
      modelVersion: activeModelVersion,
      modelHash: activeModelHash,
      neuralContext: isNeuralCoach ? (moveCtx?.afterRes || activeNeuralCtx) : null,
      searchDepth: isNeuralCoach ? (activeNeuralCtx?.searchDepth ?? 1) : undefined,
      quiescenceDepth: isNeuralCoach ? (activeNeuralCtx?.quiescenceDepth ?? 2) : undefined,
    };

    const cacheParts = {
      kind: resolvedAction,
      engineSource: coachEngineSource,
      modelHash: activeModelHash,
      fen: activeFen,
      playedUci: moveCtx ? `${moveCtx.fenBefore}|${moveCtx.uciOrSan}` : '-',
      evalSig: `${sigLines(activeLines)}|${sigLines(moveCtx?.beforeRes?.lines)}|${sigLines(moveCtx?.afterRes?.lines)}`,
      level,
      detail,
      pairKey: `${coachCompareIdxA}-${coachCompareIdxB}`,
      playerColor: activePlayerColor,
    };

    let coachRes = cCache ? cCache.get(cacheParts) : null;
    if (!coachRes) {
      if (resolvedAction === 'move' && moveCtx) {
        coachRes = cApi.explainMove({
          ...coachSrcMeta,
          fenBefore: moveCtx.fenBefore,
          playedUciOrSan: moveCtx.uciOrSan,
          engineLinesBefore: moveCtx.beforeRes?.lines || null,
          engineLinesAfter: moveCtx.afterRes?.lines || null,
          bestMoveBefore: moveCtx.beforeRes?.bestMove || null,
          evalBefore: moveCtx.beforeRes?.whiteScore || null,
          evalAfter: moveCtx.afterRes?.whiteScore || null,
          playerColor: activePlayerColor,
          learningLevel: level,
          detail,
        });
      } else if (resolvedAction === 'compare') {
        const cmpCount = Array.isArray(activeLines) ? activeLines.length : 0;
        const safeA = Math.min(Math.max(0, coachCompareIdxA), Math.max(0, cmpCount - 1));
        const safeB = Math.min(Math.max(0, coachCompareIdxB === safeA && cmpCount > 1 ? (safeA === 0 ? 1 : 0) : coachCompareIdxB), Math.max(0, cmpCount - 1));
        coachCompareIdxA = safeA;
        coachCompareIdxB = safeB;
        coachRes = cApi.compareCandidates({
          ...coachSrcMeta,
          fen: activeFen,
          engineLines: activeLines,
          primaryIdx: safeA,
          secondaryIdx: safeB,
          learningLevel: level,
          detail,
        });
      } else {
        coachRes = cApi.explainPosition({
          ...coachSrcMeta,
          fen: activeFen,
          engineLines: activeLines,
          historyMoves: gameMoves.slice(0, activePly),
          playerColor: activePlayerColor,
          learningLevel: level,
          detail,
        });
      }
      if (cCache && coachRes) cCache.set(cacheParts, coachRes);
    }

    // Optional Layer 2 LLM enhancement ONLY if user explicitly enabled AND consented AND an endpoint exists
    const extEndpoint = window.__chessio && window.__chessio.coachBackendEndpoint;
    if (settings.llmProviderEnabled && settings.externalAnalysisConsent && extEndpoint && coachRes && coachRes.ok && !coachRes.llmEnhanced) {
      const genAtStart = coachGenerationId;
      cApi.enhanceExplanationWithLLM(coachRes, {
        settings,
        backendEndpoint: extEndpoint,
        fetchImpl: typeof fetch === 'function' ? fetch.bind(window) : null,
      }).then((enhancedResp) => {
        if (genAtStart !== coachGenerationId || !enhancedResp || !enhancedResp.usedExternalLLM || !enhancedResp.result) return;
        const nextCoach = {
          ...enhancedResp.result,
          shortSummary: enhancedResp.result.llmSummary || enhancedResp.result.shortSummary,
          llmEnhanced: true,
        };
        if (cCache) cCache.set(cacheParts, nextCoach);
        const ui = window.__chessAssistantUI;
        if (ui && ui.shadowRoot) refreshCoachPanel(ui.shadowRoot);
      });
    }

    const card = document.createElement('div');
    card.className = 'ca-coach-card';
    card.id = 'ca-coach-card';

    const head = document.createElement('div');
    head.className = 'ca-coach-head';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'ca-coach-title-wrap';
    const titleEl = document.createElement('span');
    titleEl.className = 'ca-coach-title';
    titleEl.textContent = 'AI Coach';
    titleWrap.appendChild(titleEl);

    const srcPillEl = document.createElement('span');
    srcPillEl.className = `ca-src-pill ${isNeuralCoach ? 'ca-src-neural' : 'ca-src-sf'}`;
    srcPillEl.id = 'ca-coach-source-pill';
    srcPillEl.textContent = isNeuralCoach
      ? (nFilter.modelKey === 'v2c' ? 'Chessio Neural V2-C' : 'Chessio Neural V1')
      : (curMode === 'human' ? 'Human · Stockfish' : 'Stockfish');
    titleWrap.appendChild(srcPillEl);

    const badgeEl = document.createElement('span');
    const tone = (coachRes && coachRes.classification && coachRes.classification.tone) || 'info';
    badgeEl.className = `ca-coach-badge ca-tone-${tone}`;
    badgeEl.id = 'ca-coach-badge';
    badgeEl.textContent = (coachRes && coachRes.classification && coachRes.classification.badgeLabel)
      || (coachRes && coachRes.missingEngine ? 'Needs Engine' : 'Ready');
    titleWrap.appendChild(badgeEl);
    head.appendChild(titleWrap);

    const optionsButton = reviewElement(head, 'button', 'ca-coach-btn ca-coach-options');
    const showCoachOptions = () => {
      const open = panel.classList.contains('ca-options-open');
      optionsButton.textContent = open ? 'Less ▴' : 'Options ▾';
      optionsButton.setAttribute('aria-expanded', String(open));
    };
    optionsButton.addEventListener('click', () => {
      panel.classList.toggle('ca-options-open', !panel.classList.contains('ca-options-open'));
      showCoachOptions();
    });
    showCoachOptions();

    const headCtrl = document.createElement('div');
    headCtrl.className = 'ca-coach-controls';
    for (const lv of [
      { id: 'beginner', text: 'Beg', title: 'Beginner explanations' },
      { id: 'intermediate', text: 'Int', title: 'Intermediate explanations' },
      { id: 'advanced', text: 'Adv', title: 'Advanced explanations' },
    ]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `ca-coach-btn${level === lv.id ? ' ca-active' : ''}`;
      b.dataset.coachLevel = lv.id;
      b.textContent = lv.text;
      b.title = lv.title;
      headCtrl.appendChild(b);
    }

    const qaBtn = document.createElement('button');
    qaBtn.type = 'button';
    qaBtn.className = `ca-coach-btn${settings.coachModeEnabled ? ' ca-active' : ''}`;
    qaBtn.id = 'ca-coach-qa-toggle';
    qaBtn.textContent = 'Coach';
    qaBtn.title = 'Interactive Coach Q&A mode';
    headCtrl.appendChild(qaBtn);
    head.appendChild(headCtrl);
    card.appendChild(head);

    const actionsRow = document.createElement('div');
    actionsRow.className = 'ca-coach-actions';
    for (const act of [
      { id: 'position', text: 'Explain Position', disabled: false },
      { id: 'move', text: 'Explain Move', disabled: !moveCtx },
      { id: 'compare', text: 'Compare Moves', disabled: false },
    ]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `ca-coach-btn${resolvedAction === act.id ? ' ca-active' : ''}`;
      b.dataset.coachAction = act.id;
      b.textContent = act.text;
      if (act.disabled) {
        b.disabled = true;
        b.title = 'Select a played move in timeline first';
      }
      actionsRow.appendChild(b);
    }
    const detailBtn = document.createElement('button');
    detailBtn.type = 'button';
    detailBtn.className = `ca-coach-btn${detail === 'detailed' ? ' ca-active' : ''}`;
    detailBtn.id = 'ca-coach-detail-toggle';
    detailBtn.textContent = detail === 'detailed' ? 'Detailed' : 'Concise';
    actionsRow.appendChild(detailBtn);
    card.appendChild(actionsRow);

    if (settings.coachModeEnabled) {
      if (!coachQuestionState || coachQuestionState.fen !== activeFen || coachQuestionState.learningLevel !== level || coachQuestionState.engineSource !== coachEngineSource) {
        coachQuestionState = cApi.createCoachQuestion({
          ...coachSrcMeta,
          fen: activeFen,
          engineLines: activeLines,
          learningLevel: level,
        });
      }
      const qBox = document.createElement('div');
      qBox.className = 'ca-coach-question-box';
      qBox.id = 'ca-coach-question-box';

      if (coachQuestionState && coachQuestionState.ok) {
        const qPrompt = document.createElement('div');
        qPrompt.className = 'ca-coach-q-prompt';
        qPrompt.textContent = coachQuestionState.prompt;
        qBox.appendChild(qPrompt);

        const choicesRow = document.createElement('div');
        choicesRow.className = 'ca-coach-q-choices';
        for (const ch of coachQuestionState.choiceCandidates) {
          const cb = document.createElement('button');
          cb.type = 'button';
          cb.className = `ca-coach-btn${coachSelectedChoiceUci === ch.uci ? ' ca-active' : ''}`;
          cb.dataset.coachChoice = ch.uci;
          cb.textContent = ch.san;
          choicesRow.appendChild(cb);
        }
        qBox.appendChild(choicesRow);

        const inpRow = document.createElement('div');
        inpRow.className = 'ca-coach-input-row';
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'ca-coach-input';
        inp.id = 'ca-coach-reason-input';
        inp.placeholder = 'Your reasoning (e.g., fork, pin, center, safety)…';
        if (draftReasoning) inp.value = draftReasoning;
        inpRow.appendChild(inp);

        const subBtn = document.createElement('button');
        subBtn.type = 'button';
        subBtn.className = 'ca-coach-btn ca-active';
        subBtn.id = 'ca-coach-submit-btn';
        subBtn.textContent = 'Check';
        inpRow.appendChild(subBtn);

        const revBtn = document.createElement('button');
        revBtn.type = 'button';
        revBtn.className = 'ca-coach-btn';
        revBtn.id = 'ca-coach-reveal-btn';
        revBtn.textContent = 'Reveal';
        inpRow.appendChild(revBtn);
        qBox.appendChild(inpRow);

        if (coachLastAnswer && coachLastAnswer.ok) {
          const fb = document.createElement('div');
          fb.className = 'ca-coach-feedback';
          fb.id = 'ca-coach-feedback';
          fb.textContent = `${coachLastAnswer.verdict}: ${coachLastAnswer.understoodText} ${coachLastAnswer.correctionText}`.trim();
          qBox.appendChild(fb);
        }
      } else {
        const qMiss = document.createElement('div');
        qMiss.className = 'ca-coach-q-prompt';
        qMiss.textContent = (coachQuestionState && coachQuestionState.error) || 'Analyze this position with Stockfish first to start Coach Q&A.';
        qBox.appendChild(qMiss);
      }
      card.appendChild(qBox);
    }

    const showExplanation = coachEnabled || !!(qaEnabled && coachLastAnswer && coachLastAnswer.ok);

    if (showExplanation && resolvedAction === 'compare' && coachRes && coachRes.ok && Array.isArray(coachRes.candidates) && coachRes.candidates.length >= 2) {
      const cmpRow = document.createElement('div');
      cmpRow.className = 'ca-coach-compare-row';
      const selA = document.createElement('select');
      selA.className = 'ca-coach-select';
      selA.id = 'ca-coach-cmp-a';
      const selB = document.createElement('select');
      selB.className = 'ca-coach-select';
      selB.id = 'ca-coach-cmp-b';

      coachRes.candidates.forEach((cand, idx) => {
        const label = `#${cand.rank} ${cand.san} (${cand.evalText})`;
        const oA = document.createElement('option');
        oA.value = String(idx);
        oA.textContent = label;
        if (idx === coachCompareIdxA) oA.selected = true;
        selA.appendChild(oA);

        const oB = document.createElement('option');
        oB.value = String(idx);
        oB.textContent = label;
        if (idx === coachCompareIdxB) oB.selected = true;
        selB.appendChild(oB);
      });

      const vsEl = document.createElement('span');
      vsEl.textContent = 'vs';
      cmpRow.appendChild(selA);
      cmpRow.appendChild(vsEl);
      cmpRow.appendChild(selB);
      card.appendChild(cmpRow);
    }

    if (showExplanation && (!coachRes || !coachRes.ok)) {
      const errEl = document.createElement('div');
      errEl.className = 'ca-coach-summary';
      errEl.id = 'ca-coach-summary-text';
      errEl.textContent = (coachRes && coachRes.error) || 'Run Stockfish analysis to generate an explanation.';
      card.appendChild(errEl);

      if (coachRes && coachRes.missingEngine) {
        const runBtn = document.createElement('button');
        runBtn.type = 'button';
        runBtn.className = 'ca-coach-btn ca-active';
        runBtn.id = 'ca-coach-run-engine';
        runBtn.textContent = 'Analyze Position Now';
        card.appendChild(runBtn);
      }
    } else if (showExplanation && coachRes) {
      const sumEl = document.createElement('div');
      sumEl.className = 'ca-coach-summary';
      sumEl.id = 'ca-coach-summary-text';
      sumEl.textContent = coachRes.shortSummary;
      card.appendChild(sumEl);

      if (coachRes.sections || coachRes.bestSan || coachRes.evalText || coachRes.evalBeforeText) {
        const metaRow = document.createElement('div');
        metaRow.className = 'ca-coach-eval-meta';
        const leftMeta = document.createElement('span');
        const srcMetaTag = isNeuralCoach
          ? `Chessio Neural${activeModelVersion ? ` (${activeModelVersion})` : ''} · D1+Q2`
          : (curMode === 'human' ? 'Human Simulation · Stockfish' : 'Stockfish');
        const wdlMetaStr = (isNeuralCoach && coachRes.wdlSummary) ? ` · ${coachRes.wdlSummary}` : '';
        leftMeta.textContent = coachRes.evalBeforeText && coachRes.evalAfterText
          ? `${srcMetaTag}: ${coachRes.evalBeforeText} → ${coachRes.evalAfterText}${wdlMetaStr}`
          : (coachRes.kind === 'compare' && coachRes.primary && coachRes.secondary
            ? `${srcMetaTag} edge: ${coachRes.bestSan || '—'} (${coachRes.primary.evalText} vs ${coachRes.secondary.evalText})`
            : `${srcMetaTag}: ${coachRes.evalText || (coachRes.terminal ? 'Terminal' : 'Verified')} · Best ${coachRes.bestSan || '—'}${wdlMetaStr}`);
        metaRow.appendChild(leftMeta);

        const expBtn = document.createElement('button');
        expBtn.type = 'button';
        expBtn.className = 'ca-coach-btn';
        expBtn.id = 'ca-coach-expand-btn';
        const showFull = detail === 'detailed' || coachExpanded;
        expBtn.textContent = showFull ? 'Collapse' : 'Breakdown';
        metaRow.appendChild(expBtn);
        card.appendChild(metaRow);
      }

      const showFull = detail === 'detailed' || coachExpanded;
      if (showFull && coachRes.sections) {
        const secWrap = document.createElement('div');
        secWrap.className = 'ca-coach-sections';
        secWrap.id = 'ca-coach-sections';
        for (const [lbl, val] of [
          ['What Happened', coachRes.sections.whatHappened],
          ['Why Good / Bad', coachRes.sections.whyGoodOrBad],
          ['Alternative & PV', coachRes.sections.alternative],
          ['Consequence', coachRes.sections.consequence],
          ['Lesson', coachRes.sections.lesson],
        ]) {
          if (!val) continue;
          const row = document.createElement('div');
          row.className = 'ca-coach-section-row';
          const lEl = document.createElement('span');
          lEl.className = 'ca-coach-section-label';
          lEl.textContent = lbl;
          const vEl = document.createElement('span');
          vEl.textContent = val;
          row.appendChild(lEl);
          row.appendChild(vEl);
          secWrap.appendChild(row);
        }
        card.appendChild(secWrap);
      }
    }

    const liveEnd = gameSource === 'live' ? detectGameCompletion(activeFen).ended : false;
    if (gameMoves.length > 0 && showExplanation && (settings.advancedAnalysis || liveEnd)) {
      const review = cApi.buildGameReviewPlan({
        engineSource: isNeuralCoach ? 'chessio-neural' : 'stockfish',
        startFen,
        moves: gameMoves,
        gameSummary: summary,
        playerColor: activePlayerColor,
        headers: gameHeaders,
        learningLevel: level,
      });
      if (review && review.ok) {
        const revBox = document.createElement('div');
        revBox.className = 'ca-coach-review-box';
        revBox.id = 'ca-coach-review-box';

        const rTabs = document.createElement('div');
        rTabs.className = 'ca-coach-tabs';
        for (const t of [
          { id: 'summary', text: 'Game Summary' },
          { id: 'moments', text: 'Critical Moments' },
          { id: 'plan', text: 'Improvement Plan' },
        ]) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = `ca-coach-btn${coachReviewTab === t.id ? ' ca-active' : ''}`;
          b.dataset.coachReviewTab = t.id;
          b.textContent = t.text;
          rTabs.appendChild(b);
        }
        revBox.appendChild(rTabs);

        if (coachReviewTab === 'moments') {
          const mList = document.createElement('div');
          mList.className = 'ca-coach-review-list';
          const combined = [
            ...review.momentsTab.criticalMoments.map((m) => ({ ply: m.ply, text: m.headline })),
            ...review.momentsTab.missedOpportunities,
          ];
          if (combined.length === 0) {
            const p = document.createElement('div');
            p.className = 'ca-coach-disclosure';
            p.textContent = review.missingEvals ? 'Run Scan first to locate critical turning points.' : 'No sharp mistakes or missed tactics recorded in scanned moves.';
            mList.appendChild(p);
          } else {
            for (const item of combined.slice(0, 6)) {
              const mb = document.createElement('button');
              mb.type = 'button';
              mb.className = 'ca-coach-moment-btn';
              mb.dataset.anPly = String(item.ply);
              const tSpan = document.createElement('span');
              tSpan.textContent = item.text;
              const jSpan = document.createElement('span');
              jSpan.textContent = 'Jump';
              mb.appendChild(tSpan);
              mb.appendChild(jSpan);
              mList.appendChild(mb);
            }
          }
          revBox.appendChild(mList);
        } else if (coachReviewTab === 'plan') {
          const pList = document.createElement('div');
          pList.className = 'ca-coach-review-list';
          const bullets = [
            ...review.planTab.tacticalWeaknesses,
            ...review.planTab.positionalWeaknesses,
            ...review.planTab.recommendations,
          ];
          for (const txt of bullets.slice(0, 6)) {
            const p = document.createElement('div');
            p.className = 'ca-coach-section-row';
            p.textContent = `• ${txt}`;
            pList.appendChild(p);
          }
          revBox.appendChild(pList);
        } else {
          const sList = document.createElement('div');
          sList.className = 'ca-coach-review-list';
          for (const txt of [
            review.summaryTab.headline,
            review.summaryTab.openingAssessment,
            review.summaryTab.middlegameAssessment,
            review.summaryTab.endgameAssessment,
          ]) {
            const p = document.createElement('div');
            p.className = 'ca-coach-section-row';
            p.textContent = txt;
            sList.appendChild(p);
          }
          revBox.appendChild(sList);
        }

        const disc = document.createElement('div');
        disc.className = 'ca-coach-disclosure';
        disc.id = 'ca-coach-review-badges';
        disc.textContent = `${review.badges.engineEval} · ${review.badges.accuracyEstimate} · ${review.badges.interpretation}`;
        revBox.appendChild(disc);
        card.appendChild(revBox);
      }
    }

    panel.appendChild(card);
  }

  /**
   * Update the status indicator.
   * stateOrActive: boolean | 'active' | 'idle' | 'paused' | 'error'
   */
  function setStatus(shadowRoot, text, stateOrActive = true) {
    const statusEl = shadowRoot.getElementById('ca-status');
    if (!statusEl) return;

    statusEl.textContent = '';

    const dot = document.createElement('span');
    let dotMod = '';
    if (stateOrActive === true || stateOrActive === 'active') dotMod = ' ca-active';
    else if (stateOrActive === 'paused') dotMod = ' ca-paused';
    else if (stateOrActive === 'error') dotMod = ' ca-error';
    dot.className = `ca-status-dot${dotMod}`;

    const textSpan = document.createElement('span');
    textSpan.className = 'ca-status-text';
    textSpan.textContent = text;

    statusEl.appendChild(dot);
    statusEl.appendChild(textSpan);
  }

  /**
   * Toggle the UI panel visibility.
   */
  function toggleUI(container) {
    endLocalPlay();
    const host = document.getElementById('chess-assistant-host');
    if (host) {
      const isHidden = host.style.display === 'none';
      const nextVisible = isHidden;
      host.style.display = nextVisible ? '' : 'none';
      const next = updateSettings({ visible: nextVisible }, true);
      if (nextVisible) {
        clampHostToViewport(host, container);
        soundApi.playCue('toggle', next);
      }
    }
  }

  function selectSettingsPane(shadowRoot, target) {
    shadowRoot.querySelectorAll('[data-drawer-tab]').forEach(tab => {
      const selected = tab.dataset.drawerTab === target;
      tab.classList.toggle('ca-active', selected);
      tab.setAttribute('aria-pressed', String(selected));
    });
    shadowRoot.querySelectorAll('[data-drawer-pane]').forEach(pane => {
      pane.classList.toggle('ca-active', pane.dataset.drawerPane === target);
    });
    const drawer = shadowRoot.getElementById('ca-settings-drawer');
    drawer.scrollTop = 0;
    shadowRoot.getElementById('ca-main-scroll').scrollTop = 0;
  }

  function buildSettingsDrawer() {
    const drawer = document.createElement('div');
    drawer.className = 'ca-settings-drawer';
    drawer.id = 'ca-settings-drawer';

    const top = reviewElement(drawer, 'div', 'ca-settings-top');
    const heading = reviewElement(top, 'div', 'ca-settings-heading');
    reviewElement(heading, 'strong', '', 'Settings');
    reviewElement(heading, 'button', 'ca-settings-done', 'Done').id = 'ca-settings-done';
    const tabs = document.createElement('div');
    tabs.className = 'ca-drawer-tabs';
    tabs.setAttribute('role', 'group');
    tabs.setAttribute('aria-label', 'Settings categories');
    for (const t of [
      { id: 'engine', label: 'Engine' },
      { id: 'analysis', label: 'Analysis' },
      { id: 'history', label: 'History' },
      { id: 'assist', label: 'Hints' },
      { id: 'train', label: 'Training' },
      { id: 'panel', label: 'Panel' },
    ]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ca-drawer-tab${t.id === 'engine' ? ' ca-active' : ''}`;
      btn.dataset.drawerTab = t.id;
      btn.textContent = t.label;
      tabs.appendChild(btn);
    }
    top.appendChild(tabs);

    // ── Pane 1: Engine Center ─────────────────────────────────────────────
    const enginePane = document.createElement('div');
    enginePane.className = 'ca-drawer-pane ca-active';
    enginePane.dataset.drawerPane = 'engine';

    const statusSec = document.createElement('div');
    statusSec.className = 'ca-setting-section';
    const statusTitle = document.createElement('div');
    statusTitle.className = 'ca-setting-title';
    statusTitle.id = 'ca-engine-center-title';
    statusTitle.textContent = 'Stockfish 18 Engine';
    const statusRow = document.createElement('div');
    statusRow.className = 'ca-setting-row';
    const stateLabel = document.createElement('span');
    stateLabel.id = 'ca-engine-state-label';
    stateLabel.textContent = 'Initializing…';
    const actionPills = document.createElement('div');
    actionPills.className = 'ca-pill-group';
    const runBtn = document.createElement('button');
    runBtn.className = 'ca-pill';
    runBtn.id = 'ca-ec-run';
    runBtn.textContent = 'Analyze';
    const haltBtn = document.createElement('button');
    haltBtn.className = 'ca-pill';
    haltBtn.id = 'ca-ec-stop';
    haltBtn.textContent = 'Stop';
    const restartBtn = document.createElement('button');
    restartBtn.className = 'ca-pill';
    restartBtn.id = 'ca-ec-restart';
    restartBtn.textContent = 'Restart';
    actionPills.appendChild(runBtn);
    actionPills.appendChild(haltBtn);
    actionPills.appendChild(restartBtn);
    statusRow.appendChild(stateLabel);
    statusRow.appendChild(actionPills);
    statusSec.appendChild(statusTitle);
    statusSec.appendChild(statusRow);

    const modeSec = document.createElement('div');
    modeSec.className = 'ca-setting-section';

    const engineModeRow = document.createElement('div');
    engineModeRow.className = 'ca-setting-row';
    const engineModeLbl = document.createElement('span');
    engineModeLbl.textContent = 'Mode';
    const engineModePills = document.createElement('div');
    engineModePills.className = 'ca-pill-group';
    for (const em of [
      { id: 'engine', label: 'Engine' },
      { id: 'human', label: 'Human' },
      { id: 'neural', label: 'Neural' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill';
      p.dataset.settingEngineMode = em.id;
      p.textContent = em.label;
      engineModePills.appendChild(p);
    }
    engineModeRow.appendChild(engineModeLbl);
    engineModeRow.appendChild(engineModePills);
    modeSec.appendChild(engineModeRow);

    const modeRow = document.createElement('div');
    modeRow.className = 'ca-setting-row';
    const modeLbl = document.createElement('span');
    modeLbl.textContent = 'Run analysis';
    const autoPills = document.createElement('div');
    autoPills.className = 'ca-pill-group';
    for (const m of [
      { id: 'auto', label: 'Automatic' },
      { id: 'manual', label: 'Manual' },
    ]) {
      const p = document.createElement('button');
      p.className = 'ca-pill';
      p.dataset.settingAutoAnalysis = m.id;
      p.textContent = m.label;
      autoPills.appendChild(p);
    }
    modeRow.appendChild(modeLbl);
    modeRow.appendChild(autoPills);
    modeSec.appendChild(modeRow);

    const mpvRow = document.createElement('div');
    mpvRow.className = 'ca-setting-row';
    const mpvLbl = document.createElement('span');
    mpvLbl.textContent = 'Move suggestions';
    mpvLbl.title = 'Number of engine lines (MultiPV)';
    const mpvPills = document.createElement('div');
    mpvPills.className = 'ca-pill-group';
    for (const n of [1, 2, 3, 4, 5]) {
      const p = document.createElement('button');
      p.className = 'ca-pill';
      p.dataset.settingMultipv = String(n);
      p.textContent = String(n);
      mpvPills.appendChild(p);
    }
    mpvRow.appendChild(mpvLbl);
    mpvRow.appendChild(mpvPills);
    modeSec.appendChild(mpvRow);

    const hashRow = document.createElement('div');
    hashRow.className = 'ca-setting-row';
    hashRow.id = 'ca-hash-setting-row';
    const hashLbl = document.createElement('span');
    hashLbl.textContent = 'Engine memory';
    const hashPills = document.createElement('div');
    hashPills.className = 'ca-pill-group';
    for (const mb of [16, 32, 64]) {
      const p = document.createElement('button');
      p.className = 'ca-pill';
      p.dataset.settingHash = String(mb);
      p.textContent = `${mb}M`;
      hashPills.appendChild(p);
    }
    hashRow.appendChild(hashLbl);
    hashRow.appendChild(hashPills);
    modeSec.appendChild(hashRow);

    const humanSec = document.createElement('div');
    humanSec.className = 'ca-setting-section ca-human-settings ca-hidden';
    humanSec.id = 'ca-human-settings';

    const humanHeader = document.createElement('div');
    humanHeader.className = 'ca-human-header';
    const humanTitle = document.createElement('span');
    humanTitle.className = 'ca-setting-title';
    humanTitle.id = 'ca-human-settings-title';
    humanTitle.textContent = 'Human Rating (Lichess Elo)';
    const humanBadge = document.createElement('span');
    humanBadge.className = 'ca-human-badge';
    humanBadge.id = 'ca-human-rating-badge';
    humanBadge.textContent = 'Lichess ~1200';
    humanHeader.appendChild(humanTitle);
    humanHeader.appendChild(humanBadge);
    humanSec.appendChild(humanHeader);

    const eloBlock = document.createElement('div');
    eloBlock.className = 'ca-human-subblock';
    eloBlock.id = 'ca-human-elo-block';

    const eloTopRow = document.createElement('div');
    eloTopRow.className = 'ca-setting-row';
    const eloLbl = document.createElement('label');
    eloLbl.className = 'ca-setting-label';
    eloLbl.setAttribute('for', 'ca-human-elo-input');
    eloLbl.textContent = 'Playing strength';
    const eloNumWrap = document.createElement('div');
    eloNumWrap.className = 'ca-elo-num-wrap';
    const eloInput = document.createElement('input');
    eloInput.type = 'number';
    eloInput.className = 'ca-elo-num-input';
    eloInput.id = 'ca-human-elo-input';
    eloInput.min = '400';
    eloInput.max = '2400';
    eloInput.step = '1';
    eloInput.value = '1200';
    eloInput.setAttribute('aria-label', 'Human Rating (Lichess Elo)');
    const eloUnit = document.createElement('span');
    eloUnit.className = 'ca-elo-unit';
    eloUnit.textContent = 'Elo';
    eloNumWrap.appendChild(eloInput);
    eloNumWrap.appendChild(eloUnit);
    eloTopRow.appendChild(eloLbl);
    eloTopRow.appendChild(eloNumWrap);
    eloBlock.appendChild(eloTopRow);

    const eloSlider = document.createElement('input');
    eloSlider.type = 'range';
    eloSlider.className = 'ca-slider ca-slider-full';
    eloSlider.id = 'ca-human-rating-slider';
    eloSlider.min = '400';
    eloSlider.max = '2400';
    eloSlider.step = '1';
    eloSlider.value = '1200';
    eloSlider.setAttribute('aria-label', 'Human Rating Slider');
    eloBlock.appendChild(eloSlider);

    const eloTicks = document.createElement('div');
    eloTicks.className = 'ca-elo-ticks';
    eloTicks.setAttribute('aria-label', 'Numeric Elo anchors');
    for (const anchor of [400, 800, 1200, 1600, 2000, 2400]) {
      const tb = document.createElement('button');
      tb.type = 'button';
      tb.className = 'ca-elo-tick';
      tb.dataset.eloJump = String(anchor);
      tb.textContent = String(anchor);
      eloTicks.appendChild(tb);
    }
    eloBlock.appendChild(eloTicks);

    const eloValidationMsg = document.createElement('div');
    eloValidationMsg.className = 'ca-human-validation-msg ca-hidden';
    eloValidationMsg.id = 'ca-human-elo-validation';
    eloValidationMsg.textContent = 'Enter a Lichess rating between 400 and 2400 (clamped on apply).';
    eloBlock.appendChild(eloValidationMsg);

    const eloHelp = document.createElement('div');
    eloHelp.className = 'ca-human-elo-help';
    eloHelp.textContent = 'Based on Lichess ratings. Blunder protection can make play stronger than the selected level.';
    eloBlock.appendChild(eloHelp);
    const guard = document.createElement('button');
    guard.type = 'button';
    guard.className = 'ca-pill';
    guard.id = 'ca-human-guard';
    eloBlock.appendChild(guard);

    humanSec.appendChild(eloBlock);

    function createStyleControls(engine) {
      const styleCol = document.createElement('div');
      styleCol.className = 'ca-human-subblock ca-human-style-block';
      styleCol.id = engine ? 'ca-engine-style-block' : 'ca-human-style-block';
      const styleHead = document.createElement('div');
      styleHead.className = 'ca-human-subheader';
      const styleLbl = document.createElement('span');
      styleLbl.textContent = 'Playing style';
      const styleScope = document.createElement('span');
      styleScope.className = 'ca-style-scope-note';
      styleScope.id = engine ? 'ca-engine-style-scope' : 'ca-style-scope-note';
      styleScope.textContent = engine ? 'Stockfish' : 'Base rating';
      styleHead.appendChild(styleLbl);
      styleHead.appendChild(styleScope);
      const stylePills = document.createElement('div');
      stylePills.className = 'ca-pill-group';
      stylePills.setAttribute('role', 'radiogroup');
      stylePills.setAttribute('aria-label', engine ? 'Engine playing style' : 'Human playing style');
      for (const st of [
        { id: 'balanced', label: 'Balanced' },
        { id: 'aggressive', label: 'Aggressive' },
        { id: 'defensive', label: 'Defensive' },
        { id: 'positional', label: 'Positional' },
        { id: 'tactical', label: 'Tactical' },
        { id: 'risky', label: 'Risky' },
      ]) {
        const p = document.createElement('button');
        p.type = 'button';
        p.className = 'ca-pill';
        p.setAttribute('role', 'radio');
        if (engine) p.dataset.settingEngineStyle = st.id;
        else p.dataset.settingHumanStyle = st.id;
        p.textContent = st.label;
        stylePills.appendChild(p);
      }
      styleCol.appendChild(styleHead);
      styleCol.appendChild(stylePills);
      return styleCol;
    }
    const engineStyles = createStyleControls(true);
    engineStyles.classList.add('ca-hidden');
    reviewElement(engineStyles, 'div', 'ca-human-summary', '').id = 'ca-engine-style-summary';
    humanSec.appendChild(createStyleControls(false));

    const humanSummary = document.createElement('div');
    humanSummary.className = 'ca-human-summary';
    humanSummary.id = 'ca-human-summary';
    humanSec.appendChild(humanSummary);

    const neuralSec = document.createElement('div');
    neuralSec.className = 'ca-setting-section ca-neural-settings ca-hidden';
    neuralSec.id = 'ca-neural-settings';

    const neuralHeader = document.createElement('div');
    neuralHeader.className = 'ca-human-header';
    const neuralTitle = document.createElement('span');
    neuralTitle.className = 'ca-setting-title';
    neuralTitle.textContent = 'Chessio Neural Engine';
    const neuralBadge = document.createElement('span');
    neuralBadge.className = 'ca-human-badge';
    neuralBadge.id = 'ca-neural-model-badge';
    neuralBadge.textContent = 'V2-C · CHN2 L384';
    neuralHeader.appendChild(neuralTitle);
    neuralHeader.appendChild(neuralBadge);
    neuralSec.appendChild(neuralHeader);

    const neuralVerCol = document.createElement('div');
    neuralVerCol.className = 'ca-setting-col';
    const neuralVerLbl = document.createElement('span');
    neuralVerLbl.textContent = 'Model Version';
    const neuralVerPills = document.createElement('div');
    neuralVerPills.className = 'ca-pill-group';
    for (const mOpt of [
      { id: 'v2c', label: 'V2-C (Default)', title: 'CHN2 V2-C L384-H64x64 · adjustable search time' },
      { id: 'v1', label: 'V1 (Rollback)', title: 'CHNN V1 L256-H32x32 · fixed D1+Q2 baseline fallback' },
    ]) {
      const mp = document.createElement('button');
      mp.type = 'button';
      mp.className = 'ca-pill';
      mp.dataset.settingNeuralModel = mOpt.id;
      mp.textContent = mOpt.label;
      mp.title = mOpt.title;
      neuralVerPills.appendChild(mp);
    }
    neuralVerCol.appendChild(neuralVerLbl);
    neuralVerCol.appendChild(neuralVerPills);
    neuralSec.appendChild(neuralVerCol);
    const budget = reviewElement(neuralSec, 'div', 'ca-setting-row');
    budget.id = 'ca-neural-budget';
    reviewElement(budget, 'span', '', 'Thinking time per move');
    const times = reviewElement(budget, 'div', 'ca-pill-group');
    for (const ms of [50, 500, 1500]) {
      reviewElement(times, 'button', 'ca-pill', ms + ' ms').dataset.neuralTime = String(ms);
    }

    const neuralSummary = document.createElement('div');
    neuralSummary.className = 'ca-human-summary';
    neuralSummary.id = 'ca-neural-summary';
    neuralSummary.textContent = 'Neural uses an independent model without an Elo target.';
    neuralSec.appendChild(neuralSummary);

    const strengthNote = document.createElement('div');
    strengthNote.className = 'ca-setting-note';
    strengthNote.id = 'ca-engine-strength-note';
    strengthNote.textContent = 'Elo dropdown uses Stockfish Skill Level + depth/time limits (approximate strength, not calibrated Elo). Eval bar shows White-positive pawns (+ White, - Black).';

    enginePane.appendChild(statusSec);
    enginePane.appendChild(modeSec);
    enginePane.appendChild(engineStyles);
    enginePane.appendChild(humanSec);
    enginePane.appendChild(neuralSec);
    enginePane.appendChild(strengthNote);

    // ── Pane 2: Panel Settings & Personalization (Milestones 2 & 8) ─────────
    const panelPane = document.createElement('div');
    panelPane.className = 'ca-drawer-pane';
    panelPane.dataset.drawerPane = 'panel';

    // 1. Layout, Dimensions & Docking
    const layoutSec = document.createElement('div');
    layoutSec.className = 'ca-setting-section';
    const layoutTitle = document.createElement('div');
    layoutTitle.className = 'ca-setting-title';
    layoutTitle.textContent = 'Layout, Size & Docking';
    layoutSec.appendChild(layoutTitle);

    const layoutRow = document.createElement('div');
    layoutRow.className = 'ca-setting-row';
    const modePills = document.createElement('div');
    modePills.className = 'ca-pill-group';
    for (const m of [
      { id: 'full', label: 'Full' },
      { id: 'compact', label: 'Compact' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill';
      p.dataset.settingLayout = m.id;
      p.textContent = m.label;
      modePills.appendChild(p);
    }
    const dockPills = document.createElement('div');
    dockPills.className = 'ca-pill-group';
    for (const d of [
      { id: 'top-left', label: '↖' },
      { id: 'top-right', label: '↗' },
      { id: 'bottom-left', label: '↙' },
      { id: 'bottom-right', label: '↘' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill';
      p.dataset.settingDock = d.id;
      p.title = `Dock ${d.id}`;
      p.textContent = d.label;
      dockPills.appendChild(p);
    }
    const resetPosBtn = document.createElement('button');
    resetPosBtn.type = 'button';
    resetPosBtn.className = 'ca-pill';
    resetPosBtn.id = 'ca-reset-pos';
    resetPosBtn.title = 'Re-dock panel to top-right';
    resetPosBtn.textContent = 'Center/Dock';
    dockPills.appendChild(resetPosBtn);
    layoutRow.appendChild(modePills);
    layoutRow.appendChild(dockPills);
    layoutSec.appendChild(layoutRow);

    const densityRow = document.createElement('div');
    densityRow.className = 'ca-setting-row';
    const denLbl = document.createElement('span');
    denLbl.textContent = 'Density';
    const denPills = document.createElement('div');
    denPills.className = 'ca-pill-group';
    for (const dn of [
      { id: 'comfortable', label: 'Comfortable' },
      { id: 'compact', label: 'Tight' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill';
      p.dataset.settingDensity = dn.id;
      p.textContent = dn.label;
      denPills.appendChild(p);
    }
    densityRow.appendChild(denLbl);
    densityRow.appendChild(denPills);
    layoutSec.appendChild(densityRow);

    const widthRow = document.createElement('div');
    widthRow.className = 'ca-setting-row';
    const wLbl = document.createElement('span');
    wLbl.textContent = 'Panel Width';
    const wInput = document.createElement('input');
    wInput.type = 'range';
    wInput.min = '280';
    wInput.max = '520';
    wInput.step = '4';
    wInput.id = 'ca-width-slider';
    wInput.className = 'ca-slider';
    const wVal = document.createElement('span');
    wVal.id = 'ca-width-val';
    wVal.className = 'ca-slider-val';
    widthRow.appendChild(wLbl);
    widthRow.appendChild(wInput);
    widthRow.appendChild(wVal);
    layoutSec.appendChild(widthRow);

    const heightRow = document.createElement('div');
    heightRow.className = 'ca-setting-row';
    const hLbl = document.createElement('span');
    hLbl.textContent = 'Height';
    const hInput = document.createElement('input');
    hInput.type = 'range';
    hInput.min = '260';
    hInput.max = '860';
    hInput.step = '10';
    hInput.id = 'ca-height-slider';
    hInput.className = 'ca-slider';
    const hRight = document.createElement('div');
    hRight.className = 'ca-setting-split';
    const hVal = document.createElement('span');
    hVal.id = 'ca-height-val';
    hVal.className = 'ca-slider-val';
    const hAutoBtn = document.createElement('button');
    hAutoBtn.type = 'button';
    hAutoBtn.className = 'ca-mini-action';
    hAutoBtn.id = 'ca-height-auto-btn';
    hAutoBtn.textContent = 'Auto';
    hAutoBtn.title = 'Reset panel height to auto-fit content';
    hRight.appendChild(hVal);
    hRight.appendChild(hAutoBtn);
    heightRow.appendChild(hLbl);
    heightRow.appendChild(hInput);
    heightRow.appendChild(hRight);
    layoutSec.appendChild(heightRow);

    // 2. Theme Presets & Accent Colors
    const themeSec = document.createElement('div');
    themeSec.className = 'ca-setting-section';
    const themeTitle = document.createElement('div');
    themeTitle.className = 'ca-setting-title';
    themeTitle.textContent = 'Theme & Accent Color';
    themeSec.appendChild(themeTitle);

    const themePills = document.createElement('div');
    themePills.className = 'ca-pill-group';
    for (const t of [
      { id: 'smoked-obsidian', label: 'Obsidian', swatch: '#0e0f13' },
      { id: 'midnight-slate', label: 'Slate', swatch: '#0f141e' },
      { id: 'carbon-emerald', label: 'Carbon', swatch: '#0d1311' },
      { id: 'graphite-silver', label: 'Graphite', swatch: '#202329' },
      { id: 'royal-amethyst', label: 'Amethyst', swatch: '#181426' },
      { id: 'frosted-light', label: 'Light', swatch: '#e2e8f0' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill ca-swatch-pill';
      p.dataset.settingTheme = t.id;
      const dot = document.createElement('span');
      dot.className = 'ca-swatch-dot';
      dot.style.background = t.swatch;
      const txt = document.createElement('span');
      txt.textContent = t.label;
      p.appendChild(dot);
      p.appendChild(txt);
      themePills.appendChild(p);
    }
    themeSec.appendChild(themePills);

    const accentRow = document.createElement('div');
    accentRow.className = 'ca-setting-col';
    const accLbl = document.createElement('span');
    accLbl.textContent = 'Accent Highlight';
    const accentPills = document.createElement('div');
    accentPills.className = 'ca-pill-group';
    for (const a of [
      { id: 'emerald', label: 'Emerald', swatch: '#4ade80' },
      { id: 'sky', label: 'Sky', swatch: '#38bdf8' },
      { id: 'silver', label: 'Silver', swatch: '#e2e8f0' },
      { id: 'amber', label: 'Gold', swatch: '#fbbf24' },
      { id: 'violet', label: 'Violet', swatch: '#c084fc' },
      { id: 'rose', label: 'Rose', swatch: '#fb7185' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill ca-swatch-pill';
      p.dataset.settingAccent = a.id;
      const dot = document.createElement('span');
      dot.className = 'ca-swatch-dot';
      dot.style.background = a.swatch;
      const txt = document.createElement('span');
      txt.textContent = a.label;
      p.appendChild(dot);
      p.appendChild(txt);
      accentPills.appendChild(p);
    }
    accentRow.appendChild(accLbl);
    accentRow.appendChild(accentPills);
    themeSec.appendChild(accentRow);

    // 3. Glass Opacity & Blur
    const glassSec = document.createElement('div');
    glassSec.className = 'ca-setting-section';
    const glassTitle = document.createElement('div');
    glassTitle.className = 'ca-setting-title';
    glassTitle.textContent = 'Glass Surface';
    glassSec.appendChild(glassTitle);

    const opacityRow = document.createElement('div');
    opacityRow.className = 'ca-setting-row';
    const opLbl = document.createElement('span');
    opLbl.textContent = 'Opacity';
    const opInput = document.createElement('input');
    opInput.type = 'range';
    opInput.min = '55';
    opInput.max = '98';
    opInput.id = 'ca-opacity-slider';
    opInput.className = 'ca-slider';
    const opVal = document.createElement('span');
    opVal.id = 'ca-opacity-val';
    opVal.className = 'ca-slider-val';
    opacityRow.appendChild(opLbl);
    opacityRow.appendChild(opInput);
    opacityRow.appendChild(opVal);

    const blurRow = document.createElement('div');
    blurRow.className = 'ca-setting-row';
    const blLbl = document.createElement('span');
    blLbl.textContent = 'Blur';
    const blInput = document.createElement('input');
    blInput.type = 'range';
    blInput.min = '0';
    blInput.max = '32';
    blInput.id = 'ca-blur-slider';
    blInput.className = 'ca-slider';
    const blVal = document.createElement('span');
    blVal.id = 'ca-blur-val';
    blVal.className = 'ca-slider-val';
    blurRow.appendChild(blLbl);
    blurRow.appendChild(blInput);
    blurRow.appendChild(blVal);

    glassSec.appendChild(opacityRow);
    glassSec.appendChild(blurRow);

    // 4. Mini-Board & Arrow Customization
    const boardSec = document.createElement('div');
    boardSec.className = 'ca-setting-section';
    const boardTitle = document.createElement('div');
    boardTitle.className = 'ca-setting-title';
    boardTitle.textContent = 'Board & Arrows';
    boardSec.appendChild(boardTitle);

    const boardThemePills = document.createElement('div');
    boardThemePills.className = 'ca-pill-group';
    for (const bt of [
      { id: 'auto', label: 'Theme', light: '#d7dce3', dark: '#6b7d94' },
      { id: 'classic-wood', label: 'Wood', light: '#e5d5bc', dark: '#9c7a59' },
      { id: 'slate-blue', label: 'Slate', light: '#dee3e6', dark: '#73899e' },
      { id: 'tournament-green', label: 'Green', light: '#eeeed2', dark: '#769656' },
      { id: 'smoked-monochrome', label: 'Mono', light: '#cbd5e1', dark: '#475569' },
      { id: 'midnight-walnut', label: 'Walnut', light: '#d8c8b4', dark: '#6e523d' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill ca-swatch-pill';
      p.dataset.settingBoardTheme = bt.id;
      const sw = document.createElement('span');
      sw.className = 'ca-board-swatch';
      const l = document.createElement('span'); l.style.background = bt.light;
      const d = document.createElement('span'); d.style.background = bt.dark;
      sw.appendChild(l);
      sw.appendChild(d);
      const txt = document.createElement('span');
      txt.textContent = bt.label;
      p.appendChild(sw);
      p.appendChild(txt);
      boardThemePills.appendChild(p);
    }
    boardSec.appendChild(boardThemePills);

    const boardFlagsRow = document.createElement('div');
    boardFlagsRow.className = 'ca-setting-row';
    const boardFlagLbl = document.createElement('span');
    boardFlagLbl.textContent = 'Overlays';
    const boardFlagPills = document.createElement('div');
    boardFlagPills.className = 'ca-pill-group';
    const coordsToggleBtn = document.createElement('button');
    coordsToggleBtn.type = 'button';
    coordsToggleBtn.className = 'ca-pill';
    coordsToggleBtn.id = 'ca-board-coords-toggle';
    coordsToggleBtn.textContent = 'Coords';
    const arrowsToggleBtn = document.createElement('button');
    arrowsToggleBtn.type = 'button';
    arrowsToggleBtn.className = 'ca-pill';
    arrowsToggleBtn.id = 'ca-arrows-toggle';
    arrowsToggleBtn.textContent = 'Arrows';
    boardFlagPills.appendChild(coordsToggleBtn);
    boardFlagPills.appendChild(arrowsToggleBtn);
    boardFlagsRow.appendChild(boardFlagLbl);
    boardFlagsRow.appendChild(boardFlagPills);
    boardSec.appendChild(boardFlagsRow);

    const arrowStyleRow = document.createElement('div');
    arrowStyleRow.className = 'ca-setting-row';
    const arrowStyleLbl = document.createElement('span');
    arrowStyleLbl.textContent = 'Arrow Style';
    const arrowStylePills = document.createElement('div');
    arrowStylePills.className = 'ca-pill-group';
    for (const as of [
      { id: 'classic', label: 'Classic' },
      { id: 'accent', label: 'Accent' },
      { id: 'monochrome', label: 'Mono' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill';
      p.dataset.settingArrowStyle = as.id;
      p.textContent = as.label;
      arrowStylePills.appendChild(p);
    }
    arrowStyleRow.appendChild(arrowStyleLbl);
    arrowStyleRow.appendChild(arrowStylePills);
    boardSec.appendChild(arrowStyleRow);

    const arrowOpRow = document.createElement('div');
    arrowOpRow.className = 'ca-setting-row';
    const aopLbl = document.createElement('span');
    aopLbl.textContent = 'Arrow Opacity';
    const aopInput = document.createElement('input');
    aopInput.type = 'range';
    aopInput.min = '35';
    aopInput.max = '100';
    aopInput.id = 'ca-arrow-opacity-slider';
    aopInput.className = 'ca-slider';
    const aopVal = document.createElement('span');
    aopVal.id = 'ca-arrow-opacity-val';
    aopVal.className = 'ca-slider-val';
    arrowOpRow.appendChild(aopLbl);
    arrowOpRow.appendChild(aopInput);
    arrowOpRow.appendChild(aopVal);
    boardSec.appendChild(arrowOpRow);

    // 5. Sound & Notifications
    const audioSec = document.createElement('div');
    audioSec.className = 'ca-setting-section';
    const audioTitle = document.createElement('div');
    audioTitle.className = 'ca-setting-title';
    audioTitle.textContent = 'Audio & Alerts';
    audioSec.appendChild(audioTitle);

    const audioRow = document.createElement('div');
    audioRow.className = 'ca-setting-row';
    const audioPills = document.createElement('div');
    audioPills.className = 'ca-pill-group';
    const soundBtn = document.createElement('button');
    soundBtn.type = 'button';
    soundBtn.className = 'ca-pill';
    soundBtn.id = 'ca-sound-toggle';
    soundBtn.textContent = 'Sounds';
    const notifyBtn = document.createElement('button');
    notifyBtn.type = 'button';
    notifyBtn.className = 'ca-pill';
    notifyBtn.id = 'ca-notify-toggle';
    notifyBtn.textContent = 'Toasts';
    const testSoundBtn = document.createElement('button');
    testSoundBtn.type = 'button';
    testSoundBtn.className = 'ca-pill';
    testSoundBtn.id = 'ca-sound-test';
    testSoundBtn.title = 'Preview subtle Web Audio cue at current volume';
    testSoundBtn.textContent = 'Test';
    audioPills.appendChild(soundBtn);
    audioPills.appendChild(notifyBtn);
    audioPills.appendChild(testSoundBtn);

    const volInput = document.createElement('input');
    volInput.type = 'range';
    volInput.min = '0';
    volInput.max = '100';
    volInput.id = 'ca-volume-slider';
    volInput.className = 'ca-slider';
    volInput.title = 'Sound volume';
    const volVal = document.createElement('span');
    volVal.id = 'ca-volume-val';
    volVal.className = 'ca-slider-val';

    audioRow.appendChild(audioPills);
    audioRow.appendChild(volInput);
    audioRow.appendChild(volVal);
    audioSec.appendChild(audioRow);

    const scopeRow = document.createElement('div');
    scopeRow.className = 'ca-setting-row';
    const scopeLbl = document.createElement('span');
    scopeLbl.textContent = 'Cue Events';
    const scopePills = document.createElement('div');
    scopePills.className = 'ca-pill-group';
    for (const sc of [
      { id: 'all', label: 'All' },
      { id: 'results', label: 'Results' },
      { id: 'actions', label: 'Actions' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill';
      p.dataset.settingSoundScope = sc.id;
      p.textContent = sc.label;
      scopePills.appendChild(p);
    }
    scopeRow.appendChild(scopeLbl);
    scopeRow.appendChild(scopePills);
    audioSec.appendChild(scopeRow);

    // 6. Keyboard Shortcuts
    const keySec = document.createElement('div');
    keySec.className = 'ca-setting-section';
    const keyHeaderRow = document.createElement('div');
    keyHeaderRow.className = 'ca-setting-row';
    const keyTitle = document.createElement('div');
    keyTitle.className = 'ca-setting-title';
    keyTitle.textContent = 'Shortcuts (click to rebind)';
    const resetKeysBtn = document.createElement('button');
    resetKeysBtn.type = 'button';
    resetKeysBtn.className = 'ca-mini-action';
    resetKeysBtn.id = 'ca-reset-shortcuts';
    resetKeysBtn.textContent = 'Reset Keys';
    keyHeaderRow.appendChild(keyTitle);
    keyHeaderRow.appendChild(resetKeysBtn);
    keySec.appendChild(keyHeaderRow);

    const shortcutDefs = [
      { key: 'togglePanel', label: 'Toggle Panel' },
      { key: 'toggleCompact', label: 'Compact Mode' },
      { key: 'flipBoard', label: 'Flip Board' },
      { key: 'minimizePanel', label: 'Minimize' },
      { key: 'pinPanel', label: 'Pin Panel' },
      { key: 'analyzeNow', label: 'Analyze Now' },
      { key: 'stopAnalysis', label: 'Stop Analysis' },
      { key: 'toggleSuggest', label: 'Suggestion Mode' },
      { key: 'toggleThreats', label: 'Threat Radar' },
      { key: 'toggleAnalysis', label: 'Advanced Analysis' },
    ];
    for (const def of shortcutDefs) {
      const row = document.createElement('div');
      row.className = 'ca-setting-row';
      const lbl = document.createElement('span');
      lbl.textContent = def.label;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ca-shortcut-btn';
      btn.dataset.shortcutAction = def.key;
      row.appendChild(lbl);
      row.appendChild(btn);
      keySec.appendChild(row);
    }

    // Reset button
    const resetRow = document.createElement('div');
    resetRow.className = 'ca-setting-row';
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'ca-pill';
    resetBtn.id = 'ca-reset-settings';
    resetBtn.textContent = 'Reset All Defaults';
    resetRow.appendChild(resetBtn);

    panelPane.appendChild(layoutSec);
    panelPane.appendChild(themeSec);
    panelPane.appendChild(glassSec);
    panelPane.appendChild(boardSec);
    panelPane.appendChild(audioSec);
    panelPane.appendChild(keySec);
    panelPane.appendChild(resetRow);

    // ── Pane 2: Suggestion Mode & Threat Detection (Milestone 5) ────────────
    const assistPane = document.createElement('div');
    assistPane.className = 'ca-drawer-pane';
    assistPane.dataset.drawerPane = 'assist';

    const sugSec = document.createElement('div');
    sugSec.className = 'ca-setting-section';
    const sugTitle = document.createElement('div');
    sugTitle.className = 'ca-setting-title';
    sugTitle.textContent = 'Suggestion Mode';
    sugSec.appendChild(sugTitle);

    const sugRow = document.createElement('div');
    sugRow.className = 'ca-setting-row';
    const sugLbl = document.createElement('span');
    sugLbl.textContent = 'Candidate Explorer';
    const sugBtn = document.createElement('button');
    sugBtn.type = 'button';
    sugBtn.className = 'ca-pill';
    sugBtn.id = 'ca-assist-suggest-toggle';
    sugBtn.textContent = 'Off';
    sugRow.appendChild(sugLbl);
    sugRow.appendChild(sugBtn);

    const expRow = document.createElement('div');
    expRow.className = 'ca-setting-row';
    const expLbl = document.createElement('span');
    expLbl.textContent = 'Move Explanations';
    const expBtn = document.createElement('button');
    expBtn.type = 'button';
    expBtn.className = 'ca-pill';
    expBtn.id = 'ca-assist-explain-toggle';
    expBtn.textContent = 'Shown';
    expRow.appendChild(expLbl);
    expRow.appendChild(expBtn);

    const quizRow = document.createElement('div');
    quizRow.className = 'ca-setting-row';
    const quizLbl = document.createElement('span');
    quizLbl.textContent = 'Practice Quiz Mode';
    const quizDrawerBtn = document.createElement('button');
    quizDrawerBtn.type = 'button';
    quizDrawerBtn.className = 'ca-pill';
    quizDrawerBtn.id = 'ca-assist-quiz-toggle';
    quizDrawerBtn.textContent = 'Off';
    quizRow.appendChild(quizLbl);
    quizRow.appendChild(quizDrawerBtn);

    sugSec.appendChild(sugRow);
    sugSec.appendChild(expRow);
    sugSec.appendChild(quizRow);

    const thrSec = document.createElement('div');
    thrSec.className = 'ca-setting-section';
    const thrTitle = document.createElement('div');
    thrTitle.className = 'ca-setting-title';
    thrTitle.textContent = 'Threat Detection';
    thrSec.appendChild(thrTitle);

    const thrRow = document.createElement('div');
    thrRow.className = 'ca-setting-row';
    const thrLbl = document.createElement('span');
    thrLbl.textContent = 'Board & Tactical Radar';
    const thrBtn = document.createElement('button');
    thrBtn.type = 'button';
    thrBtn.className = 'ca-pill';
    thrBtn.id = 'ca-assist-threats-toggle';
    thrBtn.textContent = 'Off';
    thrRow.appendChild(thrLbl);
    thrRow.appendChild(thrBtn);
    thrSec.appendChild(thrRow);

    const ovCol = document.createElement('div');
    ovCol.className = 'ca-setting-col';
    const ovLbl = document.createElement('span');
    ovLbl.textContent = 'Visible Threat Overlays';
    const ovPills = document.createElement('div');
    ovPills.className = 'ca-overlay-toggles';
    for (const ov of [
      { id: 'checksAndMates', label: 'Checks / Mates' },
      { id: 'hanging', label: 'Hanging Pieces' },
      { id: 'tactics', label: 'Forks / Pins / Skewers' },
      { id: 'attacked', label: 'Attacked / Defended' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill';
      p.dataset.threatOverlay = ov.id;
      p.textContent = ov.label;
      ovPills.appendChild(p);
    }
    ovCol.appendChild(ovLbl);
    ovCol.appendChild(ovPills);
    thrSec.appendChild(ovCol);

    const assistNote = document.createElement('div');
    assistNote.className = 'ca-setting-note';
    assistNote.textContent = 'Click highlighted squares or PV lines to inspect threats and alternative variations. Runs 100% locally.';

    assistPane.appendChild(sugSec);
    assistPane.appendChild(thrSec);
    assistPane.appendChild(assistNote);

    // ── Pane 3: Blind Mode & Puzzle Training (Milestone 6) ────────────────
    const trainPane = document.createElement('div');
    trainPane.className = 'ca-drawer-pane';
    trainPane.dataset.drawerPane = 'train';

    const blindSec = document.createElement('div');
    blindSec.className = 'ca-setting-section';
    const blindTitle = document.createElement('div');
    blindTitle.className = 'ca-setting-title';
    blindTitle.textContent = 'Blind Mode Training';
    blindSec.appendChild(blindTitle);

    const blindToggleRow = document.createElement('div');
    blindToggleRow.className = 'ca-setting-row';
    const blindToggleLbl = document.createElement('span');
    blindToggleLbl.textContent = 'Blindfold Mask';
    const blindDrawerToggle = document.createElement('button');
    blindDrawerToggle.type = 'button';
    blindDrawerToggle.className = 'ca-pill';
    blindDrawerToggle.id = 'ca-train-blind-toggle';
    blindDrawerToggle.textContent = 'Off';
    blindToggleRow.appendChild(blindToggleLbl);
    blindToggleRow.appendChild(blindDrawerToggle);

    const blindPresetCol = document.createElement('div');
    blindPresetCol.className = 'ca-setting-col';
    const blindPresetLbl = document.createElement('span');
    blindPresetLbl.textContent = 'Hide Pieces';
    const blindPresetPills = document.createElement('div');
    blindPresetPills.className = 'ca-pill-group';
    for (const bp of [
      { id: 'hide_all', label: 'Hide All' },
      { id: 'hide_opponent', label: 'Hide Opponent' },
      { id: 'hide_own', label: 'Hide Own' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill';
      p.dataset.blindPreset = bp.id;
      p.textContent = bp.label;
      blindPresetPills.appendChild(p);
    }
    blindPresetCol.appendChild(blindPresetLbl);
    blindPresetCol.appendChild(blindPresetPills);

    const blindExtraRow = document.createElement('div');
    blindExtraRow.className = 'ca-setting-row';
    const blindExtraPills = document.createElement('div');
    blindExtraPills.className = 'ca-pill-group';
    const hideCoordsBtn = document.createElement('button');
    hideCoordsBtn.type = 'button';
    hideCoordsBtn.className = 'ca-pill';
    hideCoordsBtn.id = 'ca-train-blind-coords';
    hideCoordsBtn.textContent = 'Hide Coords';
    const hideArrowsBtn = document.createElement('button');
    hideArrowsBtn.type = 'button';
    hideArrowsBtn.className = 'ca-pill';
    hideArrowsBtn.id = 'ca-train-blind-arrows';
    hideArrowsBtn.textContent = 'Hide Arrows';
    blindExtraPills.appendChild(hideCoordsBtn);
    blindExtraPills.appendChild(hideArrowsBtn);
    blindExtraRow.appendChild(blindExtraPills);

    blindSec.appendChild(blindToggleRow);
    blindSec.appendChild(blindPresetCol);
    blindSec.appendChild(blindExtraRow);

    const puzSec = document.createElement('div');
    puzSec.className = 'ca-setting-section';
    const puzTitle = document.createElement('div');
    puzTitle.className = 'ca-setting-title';
    puzTitle.textContent = 'Puzzle Trainer';
    puzSec.appendChild(puzTitle);

    const puzRow = document.createElement('div');
    puzRow.className = 'ca-setting-row';
    const puzLbl = document.createElement('span');
    puzLbl.textContent = 'Puzzle Mode';
    const puzDrawerToggle = document.createElement('button');
    puzDrawerToggle.type = 'button';
    puzDrawerToggle.className = 'ca-pill';
    puzDrawerToggle.id = 'ca-train-puzzle-toggle';
    puzDrawerToggle.textContent = 'Off';
    puzRow.appendChild(puzLbl);
    puzRow.appendChild(puzDrawerToggle);
    puzSec.appendChild(puzRow);

    const diffCol = document.createElement('div');
    diffCol.className = 'ca-setting-col';
    const diffLbl = document.createElement('span');
    diffLbl.textContent = 'Difficulty';
    const diffPills = document.createElement('div');
    diffPills.className = 'ca-pill-group';
    for (const d of [
      { id: 'all', label: 'All' },
      { id: 'beginner', label: 'Beginner' },
      { id: 'intermediate', label: 'Interm.' },
      { id: 'advanced', label: 'Advanced' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill';
      p.dataset.puzzleDiff = d.id;
      p.textContent = d.label;
      diffPills.appendChild(p);
    }
    diffCol.appendChild(diffLbl);
    diffCol.appendChild(diffPills);
    puzSec.appendChild(diffCol);

    const themeCol = document.createElement('div');
    themeCol.className = 'ca-setting-col';
    const themePuzLbl = document.createElement('span');
    themePuzLbl.textContent = 'Theme';
    const themePuzPills = document.createElement('div');
    themePuzPills.className = 'ca-pill-group';
    for (const pt of [
      { id: 'all', label: 'All' },
      { id: 'mate_in_n', label: 'Mate in N' },
      { id: 'fork', label: 'Fork' },
      { id: 'pin', label: 'Pin' },
      { id: 'skewer', label: 'Skewer' },
      { id: 'discovered_attack', label: 'Discovered' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill';
      p.dataset.puzzleTheme = pt.id;
      p.textContent = pt.label;
      themePuzPills.appendChild(p);
    }
    themeCol.appendChild(themePuzLbl);
    themeCol.appendChild(themePuzPills);
    puzSec.appendChild(themeCol);

    const statsRow = document.createElement('div');
    statsRow.className = 'ca-setting-row';
    const statsLabel = document.createElement('span');
    statsLabel.id = 'ca-train-puzzle-stats';
    statsLabel.textContent = 'Solved: 0 · Failed: 0 · Best streak: 0';
    const resetStatsBtn = document.createElement('button');
    resetStatsBtn.type = 'button';
    resetStatsBtn.className = 'ca-pill';
    resetStatsBtn.id = 'ca-train-reset-stats';
    resetStatsBtn.textContent = 'Clear Stats';
    statsRow.appendChild(statsLabel);
    statsRow.appendChild(resetStatsBtn);
    puzSec.appendChild(statsRow);

    trainPane.appendChild(blindSec);
    trainPane.appendChild(puzSec);

    // ── Pane 3B: Advanced Analysis (Milestone 7) ──────────────────────────
    const analysisPane = document.createElement('div');
    analysisPane.className = 'ca-drawer-pane';
    analysisPane.dataset.drawerPane = 'analysis';

    const anSec = document.createElement('div');
    anSec.className = 'ca-setting-section';
    const anTitle = document.createElement('div');
    anTitle.className = 'ca-setting-title';
    anTitle.textContent = 'Game review';
    anSec.appendChild(anTitle);

    const anModeRow = document.createElement('div');
    anModeRow.className = 'ca-setting-row';
    const anModeLbl = document.createElement('span');
    anModeLbl.textContent = 'Analysis workspace';
    const anModeBtn = document.createElement('button');
    anModeBtn.type = 'button';
    anModeBtn.className = 'ca-pill';
    anModeBtn.id = 'ca-an-toggle';
    anModeBtn.textContent = 'Off';
    anModeRow.appendChild(anModeLbl);
    anModeRow.appendChild(anModeBtn);
    anSec.appendChild(anModeRow);

    const anDeepRow = document.createElement('div');
    anDeepRow.className = 'ca-setting-row';
    const anDeepLbl = document.createElement('span');
    anDeepLbl.textContent = 'Search depth';
    const anDeepPills = document.createElement('div');
    anDeepPills.className = 'ca-pill-group';
    for (const dd of [20, 22, 24]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill';
      p.dataset.analysisDeepDepth = String(dd);
      p.textContent = `D${dd}`;
      anDeepPills.appendChild(p);
    }
    anDeepRow.appendChild(anDeepLbl);
    anDeepRow.appendChild(anDeepPills);
    anSec.appendChild(anDeepRow);

    const anGraphRow = document.createElement('div');
    anGraphRow.className = 'ca-setting-row';
    const anGraphLbl = document.createElement('span');
    anGraphLbl.textContent = 'Evaluation graph';
    const anGraphBtn = document.createElement('button');
    anGraphBtn.type = 'button';
    anGraphBtn.className = 'ca-pill';
    anGraphBtn.id = 'ca-an-graph-toggle';
    anGraphBtn.textContent = 'Shown';
    anGraphRow.appendChild(anGraphLbl);
    anGraphRow.appendChild(anGraphBtn);
    anSec.appendChild(anGraphRow);

    const anInsRow = document.createElement('div');
    anInsRow.className = 'ca-setting-row';
    const anInsLbl = document.createElement('span');
    anInsLbl.textContent = 'Opening and endgame tips';
    const anInsBtn = document.createElement('button');
    anInsBtn.type = 'button';
    anInsBtn.className = 'ca-pill';
    anInsBtn.id = 'ca-an-insights-toggle';
    anInsBtn.textContent = 'Shown';
    anInsRow.appendChild(anInsLbl);
    anInsRow.appendChild(anInsBtn);
    anSec.appendChild(anInsRow);

    const autoSaveRow = document.createElement('div');
    autoSaveRow.className = 'ca-setting-row';
    const autoSaveLbl = document.createElement('span');
    autoSaveLbl.textContent = 'Auto-save finished games';
    const autoSaveBtn = document.createElement('button');
    autoSaveBtn.type = 'button';
    autoSaveBtn.className = 'ca-pill';
    autoSaveBtn.id = 'ca-an-autosave-toggle';
    autoSaveBtn.textContent = 'Enabled';
    autoSaveRow.appendChild(autoSaveLbl);
    autoSaveRow.appendChild(autoSaveBtn);
    anSec.appendChild(autoSaveRow);

    const anGraphSrcRow = document.createElement('div');
    anGraphSrcRow.className = 'ca-setting-row';
    const anGraphSrcLbl = document.createElement('span');
    anGraphSrcLbl.textContent = 'Graph source';
    const anGraphSrcPills = document.createElement('div');
    anGraphSrcPills.className = 'ca-pill-group';
    for (const gs of [
      { id: 'active', label: 'Active' },
      { id: 'stockfish', label: 'Stockfish' },
      { id: 'neural', label: 'Neural' },
      { id: 'both', label: 'Both' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill';
      p.dataset.settingGraphSource = gs.id;
      p.textContent = gs.label;
      anGraphSrcPills.appendChild(p);
    }
    anGraphSrcRow.appendChild(anGraphSrcLbl);
    anGraphSrcRow.appendChild(anGraphSrcPills);
    anSec.appendChild(anGraphSrcRow);

    const anNote = document.createElement('div');
    anNote.className = 'ca-setting-note';
    anNote.textContent = 'Active follows your selected engine. Both compares Stockfish and Neural on one graph.';
    anSec.appendChild(anNote);
    analysisPane.appendChild(anSec);

    // ── Milestone 9: AI Coach & Privacy Controls inside Analysis Drawer ───
    const coachSec = document.createElement('div');
    coachSec.className = 'ca-setting-section';
    const coachTitle = document.createElement('div');
    coachTitle.className = 'ca-setting-title';
    coachTitle.textContent = 'Coaching';
    coachSec.appendChild(coachTitle);

    const coachEnRow = document.createElement('div');
    coachEnRow.className = 'ca-setting-row';
    const coachEnLbl = document.createElement('span');
    coachEnLbl.textContent = 'AI Coach';
    const coachEnBtn = document.createElement('button');
    coachEnBtn.type = 'button';
    coachEnBtn.className = 'ca-pill';
    coachEnBtn.id = 'ca-coach-drawer-toggle';
    coachEnBtn.textContent = 'Enabled';
    coachEnRow.appendChild(coachEnLbl);
    coachEnRow.appendChild(coachEnBtn);
    coachSec.appendChild(coachEnRow);

    const coachLvRow = document.createElement('div');
    coachLvRow.className = 'ca-setting-row';
    const coachLvLbl = document.createElement('span');
    coachLvLbl.textContent = 'Learning level';
    const coachLvPills = document.createElement('div');
    coachLvPills.className = 'ca-pill-group';
    for (const lv of [
      { id: 'beginner', text: 'Beginner' },
      { id: 'intermediate', text: 'Intermediate' },
      { id: 'advanced', text: 'Advanced' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill';
      p.dataset.drawerCoachLevel = lv.id;
      p.textContent = lv.text;
      coachLvPills.appendChild(p);
    }
    coachLvRow.appendChild(coachLvLbl);
    coachLvRow.appendChild(coachLvPills);
    coachSec.appendChild(coachLvRow);

    const coachQaRow = document.createElement('div');
    coachQaRow.className = 'ca-setting-row';
    const coachQaLbl = document.createElement('span');
    coachQaLbl.textContent = 'Coach Q&A';
    const coachQaBtn = document.createElement('button');
    coachQaBtn.type = 'button';
    coachQaBtn.className = 'ca-pill';
    coachQaBtn.id = 'ca-coach-qa-drawer-toggle';
    coachQaBtn.textContent = 'Off';
    coachQaRow.appendChild(coachQaLbl);
    coachQaRow.appendChild(coachQaBtn);
    coachSec.appendChild(coachQaRow);

    const coachDetRow = document.createElement('div');
    coachDetRow.className = 'ca-setting-row';
    const coachDetLbl = document.createElement('span');
    coachDetLbl.textContent = 'Explanation detail';
    const coachDetPills = document.createElement('div');
    coachDetPills.className = 'ca-pill-group';
    for (const dt of [
      { id: 'concise', text: 'Concise' },
      { id: 'detailed', text: 'Detailed' },
    ]) {
      const p = document.createElement('button');
      p.type = 'button';
      p.className = 'ca-pill';
      p.dataset.drawerCoachDetail = dt.id;
      p.textContent = dt.text;
      coachDetPills.appendChild(p);
    }
    coachDetRow.appendChild(coachDetLbl);
    coachDetRow.appendChild(coachDetPills);
    coachSec.appendChild(coachDetRow);

    const llmRow = document.createElement('div');
    llmRow.className = 'ca-setting-row';
    const llmLbl = document.createElement('span');
    llmLbl.textContent = 'External AI phrasing';
    const llmBtn = document.createElement('button');
    llmBtn.type = 'button';
    llmBtn.className = 'ca-pill';
    llmBtn.id = 'ca-coach-llm-toggle';
    llmBtn.textContent = 'Local Only';
    llmRow.appendChild(llmLbl);
    llmRow.appendChild(llmBtn);
    coachSec.appendChild(llmRow);

    const conRow = document.createElement('div');
    conRow.className = 'ca-setting-row';
    const conLbl = document.createElement('span');
    conLbl.textContent = 'External sharing consent';
    const conBtn = document.createElement('button');
    conBtn.type = 'button';
    conBtn.className = 'ca-pill';
    conBtn.id = 'ca-coach-consent-toggle';
    conBtn.textContent = 'Declined';
    conRow.appendChild(conLbl);
    conRow.appendChild(conBtn);
    coachSec.appendChild(conRow);

    const coachNote = document.createElement('div');
    coachNote.className = 'ca-setting-note';
    coachNote.textContent = 'Coach uses local engine evaluations. External phrasing requires your consent.';
    coachSec.appendChild(coachNote);
    analysisPane.appendChild(coachSec);

    drawer.appendChild(enginePane);
    drawer.appendChild(assistPane);
    drawer.appendChild(analysisPane);
    const historyPane = reviewElement(drawer, 'div', 'ca-drawer-pane');
    historyPane.dataset.drawerPane = 'history';
    const library = reviewElement(historyPane, 'div', 'ca-setting-section');
    reviewElement(library, 'div', 'ca-setting-title', 'Saving and sorting');
    const saveRow = reviewElement(library, 'div', 'ca-setting-row');
    reviewElement(saveRow, 'span', '', 'Auto-save finished games');
    const save = reviewElement(saveRow, 'button', 'ca-pill');
    save.id = 'ca-history-autosave';
    save.setAttribute('aria-label', 'Auto-save finished games');
    const sortRow = reviewElement(library, 'div', 'ca-setting-row');
    reviewElement(sortRow, 'span', '', 'Default order');
    const order = reviewElement(sortRow, 'div', 'ca-pill-group');
    for (const [key, label] of [['newest','Newest'], ['oldest','Oldest'], ['result','Result']]) {
      reviewElement(order, 'button', 'ca-pill', label).dataset.historyOrder = key;
    }
    reviewElement(library, 'div', 'ca-setting-note', 'Games stay on this device. Turning off auto-save keeps your existing games.');
    drawer.appendChild(trainPane);
    drawer.appendChild(panelPane);
    return drawer;
  }

  function syncSettingsDrawerUI(shadowRoot, settings) {
    shadowRoot.querySelectorAll('[data-setting-layout]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.settingLayout === settings.layoutMode);
    });
    shadowRoot.querySelectorAll('[data-setting-dock]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.settingDock === settings.dock);
    });
    shadowRoot.querySelectorAll('[data-setting-theme]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.settingTheme === settings.theme);
    });
    const curAccent = settings.accentColor || 'emerald';
    shadowRoot.querySelectorAll('[data-setting-accent]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.settingAccent === curAccent);
    });
    const curDensity = settings.panelDensity || 'comfortable';
    shadowRoot.querySelectorAll('[data-setting-density]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.settingDensity === curDensity);
    });
    const wSlider = shadowRoot.getElementById('ca-width-slider');
    const wVal = shadowRoot.getElementById('ca-width-val');
    if (wSlider) wSlider.value = String(settings.width || 336);
    if (wVal) wVal.textContent = `${settings.width || 336}px`;

    const hSlider = shadowRoot.getElementById('ca-height-slider');
    const hVal = shadowRoot.getElementById('ca-height-val');
    const hAutoBtn = shadowRoot.getElementById('ca-height-auto-btn');
    const hasCustomH = typeof settings.height === 'number' && !Number.isNaN(settings.height);
    if (hSlider) hSlider.value = String(hasCustomH ? settings.height : 540);
    if (hVal) hVal.textContent = hasCustomH ? `${settings.height}px` : 'Auto';
    if (hAutoBtn) hAutoBtn.classList.toggle('ca-active', !hasCustomH);

    const curBoardTheme = settings.boardTheme || 'auto';
    shadowRoot.querySelectorAll('[data-setting-board-theme]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.settingBoardTheme === curBoardTheme);
    });
    const coordsBtn = shadowRoot.getElementById('ca-board-coords-toggle');
    if (coordsBtn) coordsBtn.classList.toggle('ca-active', settings.boardShowCoords !== false);
    const arrowsBtn = shadowRoot.getElementById('ca-arrows-toggle');
    if (arrowsBtn) arrowsBtn.classList.toggle('ca-active', settings.showArrows !== false);
    const curArrowStyle = settings.arrowStyle || 'classic';
    shadowRoot.querySelectorAll('[data-setting-arrow-style]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.settingArrowStyle === curArrowStyle);
    });
    const aopSlider = shadowRoot.getElementById('ca-arrow-opacity-slider');
    const aopVal = shadowRoot.getElementById('ca-arrow-opacity-val');
    const aopPct = Math.round((settings.arrowOpacity ?? 0.94) * 100);
    if (aopSlider) aopSlider.value = String(aopPct);
    if (aopVal) aopVal.textContent = `${aopPct}%`;

    const opSlider = shadowRoot.getElementById('ca-opacity-slider');
    const opVal = shadowRoot.getElementById('ca-opacity-val');
    if (opSlider) opSlider.value = String(Math.round(settings.opacity * 100));
    if (opVal) opVal.textContent = `${Math.round(settings.opacity * 100)}%`;

    const blSlider = shadowRoot.getElementById('ca-blur-slider');
    const blVal = shadowRoot.getElementById('ca-blur-val');
    if (blSlider) blSlider.value = String(settings.blur);
    if (blVal) blVal.textContent = `${settings.blur}px`;

    const soundToggle = shadowRoot.getElementById('ca-sound-toggle');
    if (soundToggle) soundToggle.classList.toggle('ca-active', !!settings.soundEnabled);
    const notifyToggle = shadowRoot.getElementById('ca-notify-toggle');
    if (notifyToggle) notifyToggle.classList.toggle('ca-active', !!settings.notificationsEnabled);
    const volSlider = shadowRoot.getElementById('ca-volume-slider');
    const volVal = shadowRoot.getElementById('ca-volume-val');
    const volPct = Math.round((settings.soundVolume ?? 0.35) * 100);
    if (volSlider) volSlider.value = String(volPct);
    if (volVal) volVal.textContent = `${volPct}%`;
    const curScope = settings.soundScope || 'all';
    shadowRoot.querySelectorAll('[data-setting-sound-scope]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.settingSoundScope === curScope);
    });

    const activePlayerColor = settings.playerColor || 'auto';
    const resolvedPlayerColor = detectPlayerColor();
    const colorSwitchEl = shadowRoot.getElementById('ca-color-switch');
    if (colorSwitchEl) {
      colorSwitchEl.dataset.selectedMode = activePlayerColor;
      colorSwitchEl.dataset.resolvedColor = resolvedPlayerColor;
    }
    shadowRoot.querySelectorAll('[data-player-color]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.playerColor === activePlayerColor);
      if (el.dataset.playerColor === 'auto') {
        el.title = activePlayerColor === 'auto'
          ? `Auto-detect player color (detected: ${resolvedPlayerColor === 'black' ? 'Black ♚' : 'White ♔'})`
          : 'Auto-detect player color';
      }
    });
    const myMovesBtnEl = shadowRoot.getElementById('ca-mymoves-btn');
    if (myMovesBtnEl) {
      myMovesBtnEl.title = settings.myMovesOnly
        ? `Only show ${resolvedPlayerColor === 'black' ? 'Black' : 'White'}'s best moves (hide opponent's)`
        : 'Showing best move for whoever is to move';
    }

    const autoMode = settings.autoAnalysis !== false ? 'auto' : 'manual';
    shadowRoot.querySelectorAll('[data-setting-auto-analysis]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.settingAutoAnalysis === autoMode);
    });
    const curMpv = String(settings.multiPV || 3);
    shadowRoot.querySelectorAll('[data-setting-multipv]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.settingMultipv === curMpv);
    });
    const curHash = String(settings.hashMB || 16);
    shadowRoot.querySelectorAll('[data-setting-hash]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.settingHash === curHash);
    });

    const curEngineMode = normalizeEngineMode(settings.engineMode);
    shadowRoot.querySelectorAll('[data-setting-engine-mode]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.settingEngineMode === curEngineMode);
    });
    const ecTitleEl = shadowRoot.getElementById('ca-engine-center-title');
    if (ecTitleEl) {
      ecTitleEl.textContent = curEngineMode === 'neural'
        ? 'Chessio Neural Engine'
        : (curEngineMode === 'human' ? 'Human mode · Stockfish' : 'Stockfish 18');
    }
    const humanSecEl = shadowRoot.getElementById('ca-human-settings');
    if (humanSecEl) humanSecEl.classList.toggle('ca-hidden', curEngineMode !== 'human');
    const neuralSecEl = shadowRoot.getElementById('ca-neural-settings');
    if (neuralSecEl) neuralSecEl.classList.toggle('ca-hidden', curEngineMode !== 'neural');
    const strengthNoteEl = shadowRoot.getElementById('ca-engine-strength-note');
    if (strengthNoteEl) strengthNoteEl.classList.toggle('ca-hidden', curEngineMode !== 'engine');
    const neuralPanelEl = shadowRoot.getElementById('ca-neural-panel');
    if (neuralPanelEl && (curEngineMode !== 'neural' || settings.puzzleMode)) {
      neuralPanelEl.classList.add('ca-hidden');
      neuralPanelEl.textContent = '';
    }

    const eloSelectEl = shadowRoot.getElementById('ca-elo-select');
    if (eloSelectEl) {
      eloSelectEl.disabled = curEngineMode === 'human' || curEngineMode === 'neural';
      eloSelectEl.title = curEngineMode === 'neural'
        ? 'Strength is controlled by Chessio Neural (Stockfish Elo disabled)'
        : (curEngineMode === 'human'
            ? 'Strength is controlled by Human Mode in Engine Center'
            : "Engine strength — match your opponent's Elo");
    }
    const depthSelectEl = shadowRoot.getElementById('ca-depth-select');
    if (depthSelectEl) {
      depthSelectEl.disabled = curEngineMode === 'neural';
      depthSelectEl.title = curEngineMode === 'neural'
        ? (settings.neuralModelVersion === 'v1' ? 'Chessio Neural V1 uses fixed quiescence depth (D1+Q2)' : 'V2-C uses the thinking time in Engine settings')
        : 'Analysis Depth';
    }
    shadowRoot.querySelectorAll('[data-setting-hash]').forEach((el) => {
      el.disabled = curEngineMode === 'neural';
      el.title = curEngineMode === 'neural' ? 'Stockfish hash setting unused in Neural Mode' : '';
    });
    const bestLblEl = shadowRoot.getElementById('ca-best-label');
    if (bestLblEl && !activeEngineStyle(settings)) {
      bestLblEl.textContent = settings.puzzleMode
        ? 'Puzzle'
        : (curEngineMode === 'human' ? 'Human Move' : (curEngineMode === 'neural' ? 'Neural Best' : 'Best Move'));
    }
    if (curEngineMode === 'neural') {
      syncNeuralDrawerSummary(shadowRoot);
    }

    const hApi = humanApi();
    const curHumanElo = hApi
      ? hApi.normalizeElo(settings.humanElo)
      : Math.max(400, Math.min(2400, Math.round(Number(settings.humanElo) || 1200)));
    const hrSlider = shadowRoot.getElementById('ca-human-rating-slider');
    const hrInput = shadowRoot.getElementById('ca-human-elo-input');
    const hrScope = shadowRoot.getElementById('ca-style-scope-note');
    if (hrSlider) hrSlider.value = String(curHumanElo);
    if (hrInput && shadowRoot.activeElement !== hrInput) {
      hrInput.value = String(curHumanElo);
      hrInput.classList.remove('ca-invalid');
      const valEl = shadowRoot.getElementById('ca-human-elo-validation');
      if (valEl) valEl.classList.add('ca-hidden');
    }
    if (hrScope) hrScope.textContent = `Base rating ~${curHumanElo}`;
    const guard = shadowRoot.getElementById('ca-human-guard');
    if (guard) {
      const enabled = settings.humanBlunderGuard !== false;
      guard.textContent = 'Blunder protection · ' + (enabled ? 'On' : 'Off');
      guard.classList.toggle('ca-active', enabled);
      guard.setAttribute('aria-pressed', String(enabled));
    }

    let nearestTick = 1200;
    let minTickDist = Infinity;
    for (const anchor of [400, 800, 1200, 1600, 2000, 2400]) {
      const d = Math.abs(curHumanElo - anchor);
      if (d < minTickDist) {
        minTickDist = d;
        nearestTick = anchor;
      }
    }
    shadowRoot.querySelectorAll('[data-elo-jump]').forEach((el) => {
      el.classList.toggle('ca-active', Number(el.dataset.eloJump) === nearestTick);
    });

    const engineStyle = settings.engineStyle || 'balanced';
    shadowRoot.getElementById('ca-engine-style-block')?.classList.toggle('ca-hidden', curEngineMode !== 'engine');
    shadowRoot.querySelectorAll('[data-setting-engine-style]').forEach(el => {
      const active = el.dataset.settingEngineStyle === engineStyle;
      el.classList.toggle('ca-active', active);
      el.setAttribute('aria-checked', String(active));
    });
    const engineSummary = shadowRoot.getElementById('ca-engine-style-summary');
    if (engineSummary) {
      const limit = engineStyle === 'risky' ? '0.40' : '0.25';
      engineSummary.textContent = settings.puzzleMode || settings.suggestionMode
        ? 'Style is paused during puzzles and move comparisons.'
        : engineStyle === 'balanced' ? 'Uses the original Stockfish move.'
          : (hApi?.getStyleProfile(engineStyle).summary || '') + ' Within ' + limit + ' pawns of the top line.';
    }
    const curHumanStyle = settings.humanStyle || 'balanced';
    shadowRoot.querySelectorAll('[data-setting-human-style]').forEach((el) => {
      el.classList.toggle('ca-active', el.dataset.settingHumanStyle === curHumanStyle);
      el.setAttribute('aria-checked', String(el.dataset.settingHumanStyle === curHumanStyle));
    });

    const badgeEl = shadowRoot.getElementById('ca-human-rating-badge');
    const summaryEl = shadowRoot.getElementById('ca-human-summary');
    const eloProf = hApi && typeof hApi.describeEloProfile === 'function' ? hApi.describeEloProfile(curHumanElo) : null;
    const stProf = hApi && typeof hApi.getStyleProfile === 'function' ? hApi.getStyleProfile(curHumanStyle) : { label: curHumanStyle, summary: '' };
    if (badgeEl) {
      badgeEl.textContent = `Lichess ~${curHumanElo}`;
    }
    if (summaryEl) {
      const isSparseBoundary = eloProf && (eloProf.regionConfidence === 'sparse_boundary_low' || eloProf.regionConfidence === 'sparse_boundary_high');
      summaryEl.classList.toggle('ca-boundary-warn', Boolean(isSparseBoundary));
      const notes = [stProf.summary || stProf.description || ''];
      if (isSparseBoundary && eloProf.uncertaintyNote) {
        notes.push(eloProf.uncertaintyNote);
      }
      summaryEl.textContent = notes.join(' ');
    }

    shadowRoot.querySelectorAll('[data-shortcut-action]').forEach((btn) => {
      const action = btn.dataset.shortcutAction;
      if (!btn.classList.contains('ca-recording')) {
        btn.textContent = (settings.shortcuts && settings.shortcuts[action]) || '—';
      }
    });

    const sugToolbarBtn = shadowRoot.getElementById('ca-suggest-toggle-btn');
    if (sugToolbarBtn) sugToolbarBtn.classList.toggle('ca-active-suggest', !!settings.suggestionMode);
    const thrToolbarBtn = shadowRoot.getElementById('ca-threats-toggle-btn');
    if (thrToolbarBtn) thrToolbarBtn.classList.toggle('ca-active-threats', !!settings.threatDetection);

    const aSugBtn = shadowRoot.getElementById('ca-assist-suggest-toggle');
    if (aSugBtn) {
      aSugBtn.classList.toggle('ca-active', !!settings.suggestionMode);
      aSugBtn.textContent = settings.suggestionMode ? 'Enabled' : 'Off';
    }
    const aExpBtn = shadowRoot.getElementById('ca-assist-explain-toggle');
    if (aExpBtn) {
      aExpBtn.classList.toggle('ca-active', settings.showExplanations !== false);
      aExpBtn.textContent = settings.showExplanations !== false ? 'Shown' : 'Hidden';
    }
    const aQuizBtn = shadowRoot.getElementById('ca-assist-quiz-toggle');
    if (aQuizBtn) {
      aQuizBtn.classList.toggle('ca-active', !!settings.suggestionQuizMode);
      aQuizBtn.textContent = settings.suggestionQuizMode ? 'Enabled' : 'Off';
    }
    const aThrBtn = shadowRoot.getElementById('ca-assist-threats-toggle');
    if (aThrBtn) {
      aThrBtn.classList.toggle('ca-active', !!settings.threatDetection);
      aThrBtn.textContent = settings.threatDetection ? 'Enabled' : 'Off';
    }
    const ov = settings.threatOverlays || { checksAndMates: true, hanging: true, tactics: true, attacked: true };
    shadowRoot.querySelectorAll('[data-threat-overlay]').forEach((btn) => {
      btn.classList.toggle('ca-active', ov[btn.dataset.threatOverlay] !== false);
    });

    // Milestone 6: Blind Mode & Puzzle Training controls
    const blindToolbarBtn = shadowRoot.getElementById('ca-blind-toggle-btn');
    if (blindToolbarBtn) blindToolbarBtn.classList.toggle('ca-active-blind', !!settings.blindMode);
    const puzzleToolbarBtn = shadowRoot.getElementById('ca-puzzle-toggle-btn');
    if (puzzleToolbarBtn) puzzleToolbarBtn.classList.toggle('ca-active-puzzle', !!settings.puzzleMode);

    const trBlindBtn = shadowRoot.getElementById('ca-train-blind-toggle');
    if (trBlindBtn) {
      trBlindBtn.classList.toggle('ca-active', !!settings.blindMode);
      trBlindBtn.textContent = settings.blindMode ? 'Enabled' : 'Off';
    }
    const curBlindPreset = settings.blindPreset || 'hide_all';
    shadowRoot.querySelectorAll('[data-blind-preset]').forEach((btn) => {
      btn.classList.toggle('ca-active', btn.dataset.blindPreset === curBlindPreset);
    });
    const trBlindCoords = shadowRoot.getElementById('ca-train-blind-coords');
    if (trBlindCoords) trBlindCoords.classList.toggle('ca-active', !!settings.blindHideCoords);
    const trBlindArrows = shadowRoot.getElementById('ca-train-blind-arrows');
    if (trBlindArrows) trBlindArrows.classList.toggle('ca-active', !!settings.blindHideArrows);

    const trPuzBtn = shadowRoot.getElementById('ca-train-puzzle-toggle');
    if (trPuzBtn) {
      trPuzBtn.classList.toggle('ca-active', !!settings.puzzleMode);
      trPuzBtn.textContent = settings.puzzleMode ? 'Active' : 'Off';
    }
    const curDiff = settings.puzzleDifficulty || 'all';
    shadowRoot.querySelectorAll('[data-puzzle-diff]').forEach((btn) => {
      btn.classList.toggle('ca-active', btn.dataset.puzzleDiff === curDiff);
    });
    const curTheme = settings.puzzleTheme || 'all';
    shadowRoot.querySelectorAll('[data-puzzle-theme]').forEach((btn) => {
      btn.classList.toggle('ca-active', btn.dataset.puzzleTheme === curTheme);
    });
    const puzStatsEl = shadowRoot.getElementById('ca-train-puzzle-stats');
    if (puzStatsEl) {
      const ps = settings.puzzleStats || { solved: 0, failed: 0, bestStreak: 0 };
      puzStatsEl.textContent = `Solved: ${ps.solved || 0} · Failed: ${ps.failed || 0} · Best: ${ps.bestStreak || 0}`;
    }

    // Milestone 7: Advanced Analysis controls
    const anToolbarBtn = shadowRoot.getElementById('ca-analysis-toggle-btn');
    if (anToolbarBtn) anToolbarBtn.classList.toggle('ca-active-analysis', !!settings.advancedAnalysis);
    const anDrawerBtn = shadowRoot.getElementById('ca-an-toggle');
    if (anDrawerBtn) {
      anDrawerBtn.classList.toggle('ca-active', !!settings.advancedAnalysis);
      anDrawerBtn.textContent = settings.advancedAnalysis ? 'Enabled' : 'Off';
    }
    const curDeepDepth = String(settings.analysisDeepDepth || 22);
    shadowRoot.querySelectorAll('[data-analysis-deep-depth]').forEach((btn) => {
      btn.classList.toggle('ca-active', btn.dataset.analysisDeepDepth === curDeepDepth);
    });
    const anGraphBtn = shadowRoot.getElementById('ca-an-graph-toggle');
    if (anGraphBtn) {
      anGraphBtn.classList.toggle('ca-active', settings.analysisShowGraph !== false);
      anGraphBtn.textContent = settings.analysisShowGraph !== false ? 'Shown' : 'Hidden';
    }
    const curGraphSource = settings.analysisGraphSource || 'active';
    shadowRoot.querySelectorAll('[data-setting-graph-source]').forEach((btn) => {
      btn.classList.toggle('ca-active', btn.dataset.settingGraphSource === curGraphSource);
    });
    const anInsBtn = shadowRoot.getElementById('ca-an-insights-toggle');
    if (anInsBtn) {
      anInsBtn.classList.toggle('ca-active', settings.analysisShowInsights !== false);
      anInsBtn.textContent = settings.analysisShowInsights !== false ? 'Shown' : 'Hidden';
    }
    for (const id of ['ca-an-autosave-toggle', 'ca-history-autosave']) {
      const autoSaveBtn = shadowRoot.getElementById(id);
      if (!autoSaveBtn) continue;
      autoSaveBtn.classList.toggle('ca-active', settings.autoSaveCompletedGames !== false);
      autoSaveBtn.textContent = settings.autoSaveCompletedGames !== false ? 'On' : 'Off';
      autoSaveBtn.setAttribute('aria-pressed', String(settings.autoSaveCompletedGames !== false));
    }
    shadowRoot.querySelectorAll('[data-history-order]').forEach(btn => {
      const selected = btn.dataset.historyOrder === (settings.librarySortOrder || 'newest');
      btn.classList.toggle('ca-active', selected);
      btn.setAttribute('aria-pressed', String(selected));
    });

    // Milestone 9: AI Coach & Privacy Drawer & Toolbar controls
    const coachToolbarBtn = shadowRoot.getElementById('ca-coach-toggle-btn');
    if (coachToolbarBtn) {
      coachToolbarBtn.classList.toggle('ca-active-coach', settings.aiCoachEnabled !== false || !!settings.coachModeEnabled);
    }
    const coachDrawerBtn = shadowRoot.getElementById('ca-coach-drawer-toggle');
    if (coachDrawerBtn) {
      coachDrawerBtn.classList.toggle('ca-active', settings.aiCoachEnabled !== false);
      coachDrawerBtn.textContent = settings.aiCoachEnabled !== false ? 'Enabled' : 'Off';
    }
    const curLv = settings.learningLevel || 'intermediate';
    shadowRoot.querySelectorAll('[data-drawer-coach-level]').forEach((btn) => {
      btn.classList.toggle('ca-active', btn.dataset.drawerCoachLevel === curLv);
    });
    const coachQaDrawerBtn = shadowRoot.getElementById('ca-coach-qa-drawer-toggle');
    if (coachQaDrawerBtn) {
      coachQaDrawerBtn.classList.toggle('ca-active', !!settings.coachModeEnabled);
      coachQaDrawerBtn.textContent = settings.coachModeEnabled ? 'Enabled' : 'Off';
    }
    const curDet = settings.explanationDetail || 'concise';
    shadowRoot.querySelectorAll('[data-drawer-coach-detail]').forEach((btn) => {
      btn.classList.toggle('ca-active', btn.dataset.drawerCoachDetail === curDet);
    });
    const llmBtn = shadowRoot.getElementById('ca-coach-llm-toggle');
    if (llmBtn) {
      llmBtn.classList.toggle('ca-active', !!settings.llmProviderEnabled);
      llmBtn.textContent = settings.llmProviderEnabled ? 'Enabled' : 'Local Only';
    }
    const conBtn = shadowRoot.getElementById('ca-coach-consent-toggle');
    if (conBtn) {
      conBtn.classList.toggle('ca-active', !!settings.externalAnalysisConsent);
      conBtn.textContent = settings.externalAnalysisConsent ? 'Granted' : 'Declined';
    }
  }

  // ===========================================================================
  // UI EVENT LISTENERS
  // ===========================================================================

  let activeShortcutManager = null;

  function setupUIEventListeners(shadowRoot, container) {
    document.addEventListener('visibilitychange', () => { if (document.hidden) endLocalPlay(); });
    container.addEventListener('click', e => {
      if (localPlay && !['ca-local-play', 'ca-practice-launch'].includes(e.target.id)) endLocalPlay();
    }, true);
    const host = document.getElementById('chess-assistant-host');

    const syncAndApply = (partial, toastMsg = null, immediate = false) => {
      const next = updateSettings(partial, immediate);
      applyVisualSettings(shadowRoot, host, container, next);
      syncSettingsDrawerUI(shadowRoot, next);
      if (toastMsg) {
        soundApi.showToast(shadowRoot, toastMsg, next.notificationsEnabled);
      }
      return next;
    };

    const toggleCompactMode = () => {
      const cur = getSettings();
      const nextMode = cur.layoutMode === 'compact' ? 'full' : 'compact';
      const next = syncAndApply({ layoutMode: nextMode }, `${nextMode === 'compact' ? 'Compact' : 'Full'} Mode`, true);
      refreshBoardForCurrentContext(shadowRoot);
      clampHostToViewport(host, container);
      soundApi.playCue('toggle', next);
    };

    const togglePinState = () => {
      const cur = getSettings();
      const nextPinned = !cur.pinned;
      const next = syncAndApply({ pinned: nextPinned }, nextPinned ? 'Panel pinned' : 'Panel unpinned', true);
      soundApi.playCue('toggle', next);
    };

    const toggleMinimizeState = () => {
      const cur = getSettings();
      const nextMin = !cur.minimized;
      const next = syncAndApply({ minimized: nextMin }, null, true);
      soundApi.playCue('toggle', next);
    };

    // Compact / Full Mode button
    const modeBtn = shadowRoot.getElementById('ca-mode-btn');
    if (modeBtn) modeBtn.addEventListener('click', toggleCompactMode);

    // Pin / Unpin button
    const pinBtn = shadowRoot.getElementById('ca-pin-btn');
    if (pinBtn) pinBtn.addEventListener('click', togglePinState);

    // Settings Drawer toggle button
    const settingsBtn = shadowRoot.getElementById('ca-settings-btn');
    const settingsDrawer = shadowRoot.getElementById('ca-settings-drawer');
    if (settingsBtn && settingsDrawer) {
      settingsBtn.setAttribute('aria-controls', settingsDrawer.id);
      settingsBtn.addEventListener('click', () => {
        const isOpen = settingsDrawer.classList.toggle('ca-open');
        settingsBtn.setAttribute('aria-expanded', String(isOpen));
        if (isOpen) selectSettingsPane(shadowRoot, settingsDrawer.dataset.workspace || 'engine');
        settingsBtn.classList.toggle('ca-btn-active', isOpen);
        container.classList.toggle('ca-drawer-open', isOpen);
        clampHostToViewport(host, container);
      });
      const closeDrawer = () => {
        if (settingsDrawer.classList.contains('ca-open')) settingsBtn.click();
        settingsBtn.focus?.();
      };
      shadowRoot.getElementById('ca-settings-done').addEventListener('click', closeDrawer);
      settingsDrawer.addEventListener('keydown', e => {
        if (e.key === 'Escape' && !settingsDrawer.querySelector('.ca-recording')) closeDrawer();
      });
    }

    // Minimize / Restore button
    const minimizeBtn = shadowRoot.getElementById('ca-minimize-btn');
    if (minimizeBtn) minimizeBtn.addEventListener('click', toggleMinimizeState);

    // Close button — hide the entire panel
    const closeBtn = shadowRoot.getElementById('ca-close-btn');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => {
        toggleUI(container);
      });
    }

    // Engine strength (Elo) selector — adjusts how strong the suggested moves are.
    const eloSelect = shadowRoot.getElementById('ca-elo-select');
    if (eloSelect) {
      eloSelect.addEventListener('change', (e) => {
        engineElo = parseInt(e.target.value, 10);
        updateSettings({ elo: engineElo }, true);
        console.log(`[Chess Assistant] Engine strength set to ${engineElo} Elo`);
        eloSelect.classList.toggle('ca-elo-limited', engineElo < 3600);
        analyzeCurrentPosition();
      });
    }

    // Depth selector
    const depthSelect = shadowRoot.getElementById('ca-depth-select');
    if (depthSelect) {
      depthSelect.addEventListener('change', (e) => {
        analysisDepth = parseInt(e.target.value, 10);
        updateSettings({ depth: analysisDepth }, true);
        console.log(`[Chess Assistant] Depth changed to ${analysisDepth}`);
        analyzeCurrentPosition();
      });
    }

    // Flip button — changes ONLY visual boardOrientation (does NOT alter playerColor).
    const flipBtn = shadowRoot.getElementById('ca-flip-btn');
    const doFlip = () => {
      const currentOrient = resolveBoardOrientation();
      const nextOrient = currentOrient === 'white' ? 'black' : 'white';
      syncAndApply({ boardOrientation: nextOrient }, `Board view: ${nextOrient === 'white' ? 'White bottom' : 'Black bottom'}`, true);
      if (getSettings().puzzleMode && puzzleSession) {
        window.__chessAssistantUI.updateBoard(puzzleSession.currentFen, nextOrient);
      } else if (getActiveAnalysisFEN()) {
        window.__chessAssistantUI.updateBoard(getActiveAnalysisFEN(), nextOrient);
        if (lastLines) {
          window.__chessAssistantUI.updateArrows(getArrowsLinesForView(), nextOrient);
        }
      }
    };
    if (flipBtn) flipBtn.addEventListener('click', doFlip);

    // Player Color Segmented Control (Auto / White ♔ / Black ♚)
    // Assigns player identity ONLY — does NOT flip or rotate the board.
    shadowRoot.querySelectorAll('[data-player-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.playerColor;
        const resolved = mode === 'auto' ? autoDetectPlayerColor() : mode;
        const label = mode === 'auto'
          ? `Auto (${resolved === 'black' ? 'Black ♚' : 'White ♔'})`
          : (mode === 'white' ? 'White ♔' : 'Black ♚');
        syncAndApply({ playerColor: mode }, `Player: ${label}`, true);
        lastEffectiveColor = resolved;
        if (!getActiveAnalysisFEN() && !getSettings().puzzleMode) {
          const curFen = extractFEN();
          if (curFen) lastFEN = curFen;
        }
        refreshBoardForCurrentContext(shadowRoot);
        analyzeCurrentPosition();
      });
    });

    // "My moves only" toggle — when on, suppress analysis on the opponent's turn.
    const myMovesBtn = shadowRoot.getElementById('ca-mymoves-btn');
    if (myMovesBtn) {
      myMovesBtn.addEventListener('click', () => {
        myMovesOnly = !myMovesOnly;
        updateSettings({ myMovesOnly }, true);
        myMovesBtn.classList.toggle('ca-toggle-on', myMovesOnly);
        const curPlayer = detectPlayerColor();
        myMovesBtn.title = myMovesOnly
          ? `Only show ${curPlayer === 'black' ? 'Black' : 'White'}'s best moves (hide opponent's)`
          : 'Showing best move for whoever is to move';
        console.log('[Chess Assistant] My-moves-only:', myMovesOnly);
        analyzeCurrentPosition();
      });
    }

    // Analyze / Stop controls in Best Move card & Engine Center
    const analyzeBtn = shadowRoot.getElementById('ca-analyze-btn');
    if (analyzeBtn) analyzeBtn.addEventListener('click', () => analyzeCurrentPosition(true));
    const stopBtn = shadowRoot.getElementById('ca-stop-btn');
    if (stopBtn) stopBtn.addEventListener('click', () => stopCurrentAnalysis());

    const ecRunBtn = shadowRoot.getElementById('ca-ec-run');
    if (ecRunBtn) ecRunBtn.addEventListener('click', () => analyzeCurrentPosition(true));
    const ecStopBtn = shadowRoot.getElementById('ca-ec-stop');
    if (ecStopBtn) ecStopBtn.addEventListener('click', () => stopCurrentAnalysis());
    const ecRestartBtn = shadowRoot.getElementById('ca-ec-restart');
    if (ecRestartBtn) {
      ecRestartBtn.addEventListener('click', () => {
        const curMode = normalizeEngineMode(getSettings().engineMode);
        if (curMode === 'neural' && neuralApi()) {
          neuralAnalyzeToken++;
          updateEngineCenterState('initializing', 'Neural Restart');
          window.__chessAssistantUI.setStatus('Restarting Chessio Neural…', 'paused');
          neuralApi().restart().then(
            () => {
              syncNeuralDrawerSummary(shadowRoot);
              if (normalizeEngineMode(getSettings().engineMode) === 'neural') {
                updateEngineCenterState('ready', 'Neural');
                analyzeCurrentPosition(true);
              }
            },
            (err) => {
              const msg = (err && err.message) || 'Neural restart failed';
              updateEngineCenterState('error', msg);
              window.__chessAssistantUI.setStatus(`Neural error: ${msg}`, 'error');
              renderNeuralPanel(shadowRoot, { error: msg, code: (err && err.code) || 'RESTART_FAILED' });
              syncNeuralDrawerSummary(shadowRoot);
            }
          );
          return;
        }
        updateEngineCenterState('initializing');
        window.__chessAssistantUI.setStatus('Restarting engine…', 'paused');
        chrome.runtime.sendMessage({ type: 'RESTART_ENGINE' }).catch(() => {});
      });
    }

    const neuralPanelNode = shadowRoot.getElementById('ca-neural-panel');
    if (neuralPanelNode) {
      neuralPanelNode.addEventListener('click', (e) => {
        const retryBtn = e.target.closest('[data-neural-action="retry"]');
        if (!retryBtn || !neuralApi()) return;
        neuralAnalyzeToken++;
        updateEngineCenterState('initializing', 'Retrying Neural');
        renderNeuralPanel(shadowRoot, { loading: true });
        neuralApi().restart().then(
          () => {
            syncNeuralDrawerSummary(shadowRoot);
            if (normalizeEngineMode(getSettings().engineMode) === 'neural') {
              analyzeCurrentPosition(true);
            }
          },
          (err) => {
            const msg = (err && err.message) || 'Neural retry failed';
            updateEngineCenterState('error', msg);
            renderNeuralPanel(shadowRoot, { error: msg, code: (err && err.code) || 'INIT_FAILED' });
            syncNeuralDrawerSummary(shadowRoot);
          }
        );
      });
    }

    if (neuralApi() && typeof neuralApi().subscribe === 'function') {
      neuralApi().subscribe((st) => {
        if (normalizeEngineMode(getSettings().engineMode) !== 'neural') return;
        syncNeuralDrawerSummary(shadowRoot);
        if (st.status === 'ready' && !st.activeRequestId && engineState === 'initializing') {
          updateEngineCenterState('ready', 'Neural');
        }
      });
    }

    // Drawer tab switching
    shadowRoot.querySelectorAll('[data-drawer-tab]').forEach((tab) => {
      tab.addEventListener('click', () => selectSettingsPane(shadowRoot, tab.dataset.drawerTab));
    });

    // Engine Center settings pills
    shadowRoot.querySelectorAll('[data-setting-engine-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const prevMode = normalizeEngineMode(getSettings().engineMode);
        const nextMode = normalizeEngineMode(btn.dataset.settingEngineMode);
        if (gameScanActive && prevMode !== nextMode) {
          gameScanActive = false;
          gameScanQueue = [];
          gameScanReqId = null;
        }
        if (prevMode === 'neural' && nextMode !== 'neural') {
          neuralAnalyzeToken++;
          if (neuralApi()) neuralApi().stop();
          lastNeuralResult = null;
          lastNeuralFen = null;
          renderNeuralPanel(shadowRoot, null);
        } else if (prevMode !== 'neural' && nextMode === 'neural') {
          clearTimeout(analysisWatchdog);
          activeRequestId++;
          chrome.runtime.sendMessage({ type: 'STOP_ENGINE', requestId: activeRequestId }).catch(() => {});
          lastLines = null;
          lastRawLines = null;
          lastAnalyzedFEN = null;
          currentSuggestions = null;
        }
        const label = nextMode === 'neural'
          ? (getSettings().neuralModelVersion === 'v1' ? 'Chessio Neural V1 (Rollback)' : 'Chessio Neural V2-C')
          : (nextMode === 'human' ? 'Human Mode' : 'Engine Mode');
        syncAndApply({ engineMode: nextMode }, label, true);
        if (nextMode === 'neural' && neuralApi()) {
          neuralApi().init({ modelVersion: getSettings().neuralModelVersion || 'v2c' }).catch(() => {});
        }
        analyzeCurrentPosition(false);
      });
    });

    shadowRoot.querySelectorAll('[data-neural-time]').forEach(btn => {
      btn.addEventListener('click', () => {
        neuralAnalyzeToken++;
        lastNeuralResult = lastNeuralFen = null;
        syncAndApply({ neuralTimeMs: Number(btn.dataset.neuralTime) }, null, true);
        analyzeCurrentPosition(true, {forceFresh:true});
      });
    });
    shadowRoot.querySelectorAll('[data-setting-neural-model]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const prevVer = getSettings().neuralModelVersion === 'v1' ? 'v1' : 'v2c';
        const nextVer = btn.dataset.settingNeuralModel === 'v1' ? 'v1' : 'v2c';
        if (prevVer === nextVer) return;
        neuralAnalyzeToken++;
        if (gameScanActive && gameScanSource === 'chessio-neural') {
          gameScanActive = false;
          gameScanQueue = [];
          gameScanReqId = null;
        }
        lastNeuralResult = null;
        lastNeuralFen = null;
        currentSuggestions = null;
        resetCoachTransientState();
        const label = nextVer === 'v1' ? 'Neural V1 Rollback' : 'Neural V2-C Active';
        syncAndApply({ neuralModelVersion: nextVer }, label, true);
        if (neuralApi()) {
          if (normalizeEngineMode(getSettings().engineMode) === 'neural') {
            renderNeuralPanel(shadowRoot, { loading: true, modelKey: nextVer });
            neuralApi().setModelKey(nextVer, { restartNow: true }).then(
              () => {
                syncNeuralDrawerSummary(shadowRoot);
                analyzeCurrentPosition(true);
              },
              (err) => {
                const msg = (err && err.message) || 'Neural model switch failed';
                renderNeuralPanel(shadowRoot, { error: msg, code: (err && err.code) || 'SWITCH_FAILED', modelKey: nextVer });
                syncNeuralDrawerSummary(shadowRoot);
              }
            );
          } else {
            neuralApi().setModelKey(nextVer, { restartNow: false }).catch(() => {});
          }
        }
        refreshAnalysisPanel(shadowRoot);
        refreshCoachPanel(shadowRoot);
      });
    });

    const humanRatingSlider = shadowRoot.getElementById('ca-human-rating-slider');
    const humanEloInput = shadowRoot.getElementById('ca-human-elo-input');
    const humanEloValidation = shadowRoot.getElementById('ca-human-elo-validation');
    const clampHumanEloVal = (rawVal) => {
      const hApi = humanApi();
      return hApi ? hApi.normalizeElo(rawVal) : Math.max(400, Math.min(2400, Math.round(Number(rawVal) || 1200)));
    };

    if (humanRatingSlider) {
      humanRatingSlider.addEventListener('input', (e) => {
        const val = clampHumanEloVal(e.target.value);
        if (humanEloInput) {
          humanEloInput.value = String(val);
          humanEloInput.classList.remove('ca-invalid');
        }
        if (humanEloValidation) humanEloValidation.classList.add('ca-hidden');
        syncAndApply({ humanElo: val });
      });
      humanRatingSlider.addEventListener('change', (e) => {
        const val = clampHumanEloVal(e.target.value);
        if (humanEloInput) humanEloInput.value = String(val);
        syncAndApply({ humanElo: val }, `Human Rating: Lichess ~${val}`, true);
        if (normalizeEngineMode(getSettings().engineMode) === 'human') analyzeCurrentPosition(false);
      });
    }

    if (humanEloInput) {
      const commitHumanInput = (announce = true) => {
        const raw = Number(humanEloInput.value);
        const val = Number.isFinite(raw) ? clampHumanEloVal(raw) : clampHumanEloVal(getSettings().humanElo);
        humanEloInput.value = String(val);
        humanEloInput.classList.remove('ca-invalid');
        if (humanRatingSlider) humanRatingSlider.value = String(val);
        if (humanEloValidation) humanEloValidation.classList.add('ca-hidden');
        syncAndApply({ humanElo: val }, announce ? `Human Rating: Lichess ~${val}` : undefined, announce);
        if (announce && normalizeEngineMode(getSettings().engineMode) === 'human') {
          analyzeCurrentPosition(false);
        }
      };

      humanEloInput.addEventListener('input', () => {
        const rawStr = String(humanEloInput.value || '').trim();
        if (!rawStr) {
          humanEloInput.classList.add('ca-invalid');
          if (humanEloValidation) humanEloValidation.classList.remove('ca-hidden');
          return;
        }
        const parsed = Number(rawStr);
        if (!Number.isFinite(parsed) || parsed < 400 || parsed > 2400) {
          humanEloInput.classList.add('ca-invalid');
          if (humanEloValidation) humanEloValidation.classList.remove('ca-hidden');
          return;
        }
        const val = clampHumanEloVal(parsed);
        humanEloInput.classList.remove('ca-invalid');
        if (humanEloValidation) humanEloValidation.classList.add('ca-hidden');
        if (humanRatingSlider) humanRatingSlider.value = String(val);
        syncAndApply({ humanElo: val });
      });

      humanEloInput.addEventListener('change', () => commitHumanInput(true));
      humanEloInput.addEventListener('blur', () => commitHumanInput(false));
      humanEloInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commitHumanInput(true);
        }
      });
    }

    shadowRoot.querySelectorAll('[data-elo-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = clampHumanEloVal(btn.dataset.eloJump);
        if (humanEloInput) {
          humanEloInput.value = String(val);
          humanEloInput.classList.remove('ca-invalid');
        }
        if (humanEloValidation) humanEloValidation.classList.add('ca-hidden');
        if (humanRatingSlider) humanRatingSlider.value = String(val);
        syncAndApply({ humanElo: val }, `Human Rating: Lichess ~${val}`, true);
        if (normalizeEngineMode(getSettings().engineMode) === 'human') analyzeCurrentPosition(false);
      });
    });

    shadowRoot.getElementById('ca-human-guard')?.addEventListener('click', () => {
      const enabled = getSettings().humanBlunderGuard === false;
      syncAndApply({ humanBlunderGuard: enabled }, 'Blunder protection ' + (enabled ? 'on' : 'off'), true);
      analyzeCurrentPosition(false);
    });

    shadowRoot.querySelectorAll('[data-setting-engine-style]').forEach(btn => {
      btn.addEventListener('click', () => {
        syncAndApply({ engineStyle: btn.dataset.settingEngineStyle }, null, true);
        analyzeCurrentPosition(false);
      });
    });
    shadowRoot.querySelectorAll('[data-setting-human-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const style = btn.dataset.settingHumanStyle;
        const hApi = humanApi();
        const label = hApi ? hApi.getStyleProfile(style).label : style;
        syncAndApply({ humanStyle: style }, `Style: ${label}`, true);
        analyzeCurrentPosition(false);
      });
    });

    // Milestone 5: Suggestion Mode & Threat Detection event listeners
    const handleToggleSuggestionMode = () => {
      const cur = getSettings();
      const nextVal = !cur.suggestionMode;
      selectedSuggestionIdx = 0;
      currentQuizState = { revealed: false, guessResult: null, shuffledUcis: [] };
      const next = syncAndApply({ suggestionMode: nextVal }, nextVal ? 'Suggestion Mode on' : 'Suggestion Mode off', true);
      soundApi.playCue('toggle', next);

      const activeFen = getActiveAnalysisFEN() || lastFEN || lastAnalyzedFEN;
      const isNeural = normalizeEngineMode(next.engineMode) === 'neural';
      const hasSrc = isNeural
        ? Boolean(lookupActiveNeuralForFen(activeFen, next))
        : Boolean(((next.engineMode === 'human' && lastRawLines) ? lastRawLines : (lastRawLines || lastLines))?.length >= 2);
      if (activeFen && (activeEngineStyle(cur) || activeEngineStyle(next))) {
        analyzeCurrentPosition(false);
      } else if (nextVal && activeFen && !hasSrc && next.autoAnalysis !== false) {
        if (lastFEN || activeFen) analyzeCurrentPosition(false);
        else refreshSuggestionView(shadowRoot, activeFen);
      } else {
        refreshSuggestionView(shadowRoot, activeFen);
      }
    };

    const handleToggleThreatDetection = () => {
      const cur = getSettings();
      const nextVal = !cur.threatDetection;
      selectedThreatId = null;
      const next = syncAndApply({ threatDetection: nextVal }, nextVal ? 'Threat Detection on' : 'Threat Detection off', true);
      soundApi.playCue('toggle', next);
      refreshThreatDetection(shadowRoot, lastFEN || lastAnalyzedFEN);
    };

    const sugBtnEl = shadowRoot.getElementById('ca-suggest-toggle-btn');
    if (sugBtnEl) sugBtnEl.addEventListener('click', handleToggleSuggestionMode);
    const aSugToggle = shadowRoot.getElementById('ca-assist-suggest-toggle');
    if (aSugToggle) aSugToggle.addEventListener('click', handleToggleSuggestionMode);

    const thrBtnEl = shadowRoot.getElementById('ca-threats-toggle-btn');
    if (thrBtnEl) thrBtnEl.addEventListener('click', handleToggleThreatDetection);
    const aThrToggle = shadowRoot.getElementById('ca-assist-threats-toggle');
    if (aThrToggle) aThrToggle.addEventListener('click', handleToggleThreatDetection);

    const aExpToggle = shadowRoot.getElementById('ca-assist-explain-toggle');
    if (aExpToggle) {
      aExpToggle.addEventListener('click', () => {
        const nextVal = !(getSettings().showExplanations !== false);
        syncAndApply({ showExplanations: nextVal }, nextVal ? 'Explanations shown' : 'Explanations hidden', true);
        refreshSuggestionView(shadowRoot, lastFEN || lastAnalyzedFEN);
      });
    }

    const toggleQuizMode = () => {
      const nextVal = !getSettings().suggestionQuizMode;
      currentQuizState = { revealed: false, guessResult: null, shuffledUcis: [] };
      syncAndApply({ suggestionQuizMode: nextVal }, nextVal ? 'Practice Quiz enabled' : 'Practice Quiz off', true);
      refreshSuggestionView(shadowRoot, lastFEN || lastAnalyzedFEN);
    };
    const aQuizToggle = shadowRoot.getElementById('ca-assist-quiz-toggle');
    if (aQuizToggle) aQuizToggle.addEventListener('click', toggleQuizMode);

    shadowRoot.querySelectorAll('[data-threat-overlay]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.threatOverlay;
        const curOv = { ...(getSettings().threatOverlays || { checksAndMates: true, hanging: true, tactics: true, attacked: true }) };
        curOv[key] = curOv[key] === false;
        syncAndApply({ threatOverlays: curOv }, null, true);
        refreshThreatDetection(shadowRoot, lastFEN || lastAnalyzedFEN);
      });
    });

    // Delegated clicks inside #ca-pv-lines, #ca-gameover-banner, #ca-suggest-panel, #ca-threat-panel, and #ca-board
    const handleReviewAction = (action) => {
      if (!action) return;
      if (action === 'history') { setHistoryWorkspace(true); return; }
      if (action === 'import-file') {
        setAdvancedAnalysis(true, { openIo: true });
        shadowRoot.getElementById('ca-an-pgn-file')?.click();
        return;
      }
      if (action === 'prev-move') {
        if (lastFEN && gameSource === 'live') syncLiveGameHistory(lastFEN, null);
        const targetPly = Math.max(0, gameMoves.length - 1);
        setAdvancedAnalysis(true, { jumpPly: targetPly });
        return;
      }
      if (action === 'open-analysis') {
        setAdvancedAnalysis(true);
        return;
      }
      if (action === 'scan-game') {
        setAdvancedAnalysis(true, { autoScan: true });
        return;
      }
      if (action === 'import-pgn') {
        setAdvancedAnalysis(true, { openIo: true });
      }
    };

    const goBannerEl = shadowRoot.getElementById('ca-gameover-banner');
    if (goBannerEl) {
      goBannerEl.addEventListener('click', (e) => {
        const hit = e.target.closest ? e.target.closest('[data-go-action]') : null;
        if (hit) handleReviewAction(hit.dataset.goAction);
      });
    }

    const pvContainerEl = shadowRoot.getElementById('ca-pv-lines');
    if (pvContainerEl) {
      pvContainerEl.addEventListener('click', (e) => {
        const termBtn = e.target.closest ? e.target.closest('[data-term-action]') : null;
        if (termBtn) {
          handleReviewAction(termBtn.dataset.termAction);
          return;
        }
        const row = e.target.closest ? e.target.closest('[data-candidate-idx]') : null;
        if (!row) return;
        const idx = parseInt(row.dataset.candidateIdx, 10);
        if (!Number.isNaN(idx)) {
          selectedSuggestionIdx = idx;
          refreshSuggestionView(shadowRoot, getActiveAnalysisFEN() || lastFEN || lastAnalyzedFEN);
        }
      });
    }

    const sugPanelEl = shadowRoot.getElementById('ca-suggest-panel');
    if (sugPanelEl) {
      sugPanelEl.addEventListener('click', (e) => {
        const activeFen = getActiveAnalysisFEN() || lastFEN || lastAnalyzedFEN;
        const quizToggleHit = e.target.closest ? e.target.closest('#ca-quiz-toggle-btn') : null;
        if (quizToggleHit) {
          toggleQuizMode();
          return;
        }
        const revealHit = e.target.closest ? e.target.closest('#ca-quiz-reveal-btn') : null;
        if (revealHit) {
          currentQuizState.revealed = true;
          currentQuizState.guessResult = null;
          refreshSuggestionView(shadowRoot, activeFen);
          return;
        }
        const guessBtn = e.target.closest ? e.target.closest('[data-quiz-guess-uci]') : null;
        if (guessBtn && suggestionsApi() && currentSuggestions) {
          currentQuizState.revealed = true;
          currentQuizState.guessResult = suggestionsApi().evaluateQuizGuess(currentSuggestions, guessBtn.dataset.quizGuessUci);
          if (currentQuizState.guessResult && currentQuizState.guessResult.matchedRank) {
            selectedSuggestionIdx = currentQuizState.guessResult.matchedRank - 1;
          }
          refreshSuggestionView(shadowRoot, activeFen);
        }
      });
    }

    const thrPanelEl = shadowRoot.getElementById('ca-threat-panel');
    if (thrPanelEl) {
      thrPanelEl.addEventListener('click', (e) => {
        const item = e.target.closest ? e.target.closest('[data-threat-id]') : null;
        if (!item) return;
        const id = item.dataset.threatId;
        selectedThreatId = selectedThreatId === id ? null : id;
        refreshThreatDetection(shadowRoot, lastFEN || lastAnalyzedFEN);
      });
    }

    const miniBoardEl = shadowRoot.getElementById('ca-board');
    if (miniBoardEl) {
      miniBoardEl.addEventListener('click', (e) => {
        const settings = getSettings();
        const sqEl = e.target.closest ? e.target.closest('.ca-square') : null;
        const sq = sqEl && sqEl.dataset ? sqEl.dataset.sq : null;
        if (!sq) return;

        // Priority 1: Blind Mode interactive drill square selection
        if (settings.blindMode && blindDrill && blindDrill.subKind !== 'identify_square' && blindApi()) {
          let evalRes = null;
          if (blindDrill.kind === 'coordinate') evalRes = blindApi().evaluateCoordinateClick(blindDrill, sq);
          else if (blindDrill.kind === 'recall') evalRes = blindApi().evaluateRecallAnswer(blindDrill, sq);
          else if (blindDrill.kind === 'visualize') evalRes = blindApi().evaluateVisualizationClick(blindDrill, sq);
          if (evalRes) {
            blindStats.total++;
            if (evalRes.correct) {
              blindStats.correct++;
              blindStats.streak++;
            } else {
              blindStats.streak = 0;
            }
            blindLastResult = evalRes;
            refreshBlindModeView(shadowRoot);
          }
          return;
        }

        // Priority 2: Puzzle Mode interactive click-to-move
        if (settings.puzzleMode && puzzleSession && puzzleSession.status !== 'solved' && chessApi()) {
          const cState = chessApi().parseFEN(puzzleSession.currentFen);
          const col = sq.charCodeAt(0) - 97;
          const row = 8 - parseInt(sq[1], 10);
          const pieceOnSq = cState && row >= 0 && row < 8 && col >= 0 && col < 8 ? cState.board[row][col] : null;
          const ownPiece = !!(pieceOnSq && ((cState.turn === 'w' && pieceOnSq === pieceOnSq.toUpperCase()) || (cState.turn === 'b' && pieceOnSq === pieceOnSq.toLowerCase())));

          if (!puzzleSelectedSq) {
            if (ownPiece) {
              puzzleSelectedSq = sq;
              applyBoardHighlights(shadowRoot);
            }
            return;
          }
          if (puzzleSelectedSq === sq) {
            puzzleSelectedSq = null;
            applyBoardHighlights(shadowRoot);
            return;
          }
          const attempt = puzzleSelectedSq + sq;
          const isValidTry = chessApi().generateLegalMoves(cState).some((m) => m.uci.startsWith(attempt));
          if (!isValidTry && ownPiece) {
            puzzleSelectedSq = sq;
            applyBoardHighlights(shadowRoot);
            return;
          }
          puzzleSelectedSq = null;
          handlePuzzleMoveAttempt(shadowRoot, attempt);
          return;
        }

        // Priority 3: Advanced Analysis interactive variation exploration click-to-move
        if (settings.advancedAnalysis && !settings.puzzleMode && chessApi()) {
          const activeVarFen = getActiveAnalysisFEN();
          const cState = activeVarFen ? chessApi().parseFEN(activeVarFen) : null;
          if (cState) {
            const col = sq.charCodeAt(0) - 97;
            const row = 8 - parseInt(sq[1], 10);
            const pieceOnSq = row >= 0 && row < 8 && col >= 0 && col < 8 ? cState.board[row][col] : null;
            const ownPiece = !!(pieceOnSq && ((cState.turn === 'w' && pieceOnSq === pieceOnSq.toUpperCase()) || (cState.turn === 'b' && pieceOnSq === pieceOnSq.toLowerCase())));

            if (!varSelectedSq) {
              if (ownPiece) {
                varSelectedSq = sq;
                applyBoardHighlights(shadowRoot);
                return;
              }
            } else if (varSelectedSq === sq) {
              varSelectedSq = null;
              applyBoardHighlights(shadowRoot);
              return;
            } else {
              const attempt = varSelectedSq + sq;
              const isValidTry = chessApi().generateLegalMoves(cState).some((m) => m.uci.startsWith(attempt));
              if (isValidTry && playVariationMove(shadowRoot, attempt)) {
                return;
              }
              if (ownPiece) {
                varSelectedSq = sq;
                applyBoardHighlights(shadowRoot);
                return;
              }
              varSelectedSq = null;
              applyBoardHighlights(shadowRoot);
            }
          }
        }

        // Priority 4: Threat square inspection
        if (!settings.threatDetection || !currentThreatReport) return;
        const hit = getVisibleThreats(currentThreatReport, settings).find(
          (t) => t.targetSquare === sq || (Array.isArray(t.squares) && t.squares.includes(sq))
        );
        if (hit) {
          selectedThreatId = selectedThreatId === hit.id ? null : hit.id;
          refreshThreatDetection(shadowRoot, lastFEN || lastAnalyzedFEN);
        }
      });
    }

    // Milestone 6: Blind Mode & Puzzle Training Event Listeners
    const handleToggleBlindMode = () => {
      const nextVal = !getSettings().blindMode;
      blindLastResult = null;
      blindPeekUntil = 0;
      const next = syncAndApply({ blindMode: nextVal }, nextVal ? 'Blind Mode enabled' : 'Blind Mode off', true);
      soundApi.playCue('toggle', next);
      refreshBlindModeView(shadowRoot);
    };

    const handleTogglePuzzleMode = () => {
      historyViewActive = false;
      const nextVal = !getSettings().puzzleMode;
      if (nextVal && gameScanActive) {
        gameScanActive = false;
        gameScanQueue = [];
        gameScanReqId = null;
      }
      const next = syncAndApply({ puzzleMode: nextVal }, nextVal ? 'Puzzle Mode active' : 'Puzzle Mode off', true);
      soundApi.playCue('toggle', next);
      startOrRefreshPuzzleMode(shadowRoot, false);
      refreshAnalysisPanel(shadowRoot);
      refreshHistoryPanel(shadowRoot);
      refreshCoachPanel(shadowRoot);
    };

    // Milestone 7 + Corrective + Milestone 10: Advanced Analysis, History & Workspace Switcher
    function setHistoryWorkspace(open) {
      endLocalPlay();
      historyViewActive = !!open;
      shadowRoot.getElementById('ca-main-scroll').scrollTop = 0;
      const curSettings = getSettings();
      applyVisualSettings(shadowRoot, host, container, curSettings);
      refreshHistoryPanel(shadowRoot);
      refreshCoachPanel(shadowRoot);
    }

    function setAdvancedAnalysis(nextVal, opts = {}) {
      endLocalPlay();
      historyViewActive = false;
      const targetVal = !!nextVal;
      reviewView = typeof opts.jumpPly === 'number' || opts.openIo ? 'board' : 'summary';
      if (targetVal && lastFEN && gameSource === 'live') {
        syncLiveGameHistory(lastFEN, null);
      }
      if (!targetVal) {
        gameScanActive = false;
        gameScanQueue = [];
        gameScanReqId = null;
        variationExplorer = null;
        varSelectedSq = null;
        analysisIoOpen = false;
        resetCoachTransientState();
        gameCursor = -1;
        if (gameSource !== 'live') {
          gameSource = 'live';
          // Imported moves must never be presented as the current game's Coach context.
          gameMoves = [];
          gameHeaders = {};
          gameStartFen = chessApi()?.START_FEN;
          lastLiveEnded = false;
          multiGameImports = null;
          legacySnapshotCache = null;
          if (lastFEN) syncLiveGameHistory(lastFEN, null);
        }
      } else {
        if (opts.openIo) analysisIoOpen = true;
        if (typeof opts.jumpPly === 'number') {
          const maxPly = gameMoves.length;
          const clamped = Math.max(0, Math.min(maxPly, opts.jumpPly));
          gameCursor = (gameSource === 'live' && clamped === maxPly) ? -1 : clamped;
          variationExplorer = null;
          varSelectedSq = null;
          resetCoachTransientState();
        }
      }
      const prevSetting = !!getSettings().advancedAnalysis;
      const toastMsg = prevSetting !== targetVal
        ? (targetVal ? 'Analysis Workspace' : 'Live Engine Workspace')
        : null;
      const next = syncAndApply({ advancedAnalysis: targetVal }, toastMsg, true);
      if (prevSetting !== targetVal) soundApi.playCue('toggle', next);
      refreshHistoryPanel(shadowRoot);
      refreshAnalysisPanel(shadowRoot);
      refreshCoachPanel(shadowRoot);
      refreshBoardForCurrentContext(shadowRoot);
      if (opts.startPractice) {
        reviewView = 'board';
        startLocalPlay();
        if (!localPlay) analyzeCurrentPosition(true);
        return;
      }
      if (targetVal && opts.autoScan && gameMoves.length > 0 && !gameScanActive) {
        startOrStopGameScan(shadowRoot);
        return;
      }
      if (lastFEN || getActiveAnalysisFEN()) {
        analyzeCurrentPosition(targetVal && typeof opts.jumpPly === 'number');
      }
    }

    const handleToggleAdvancedAnalysis = () => {
      setAdvancedAnalysis(!getSettings().advancedAnalysis);
    };

    const wsLiveBtnEl = shadowRoot.getElementById('ca-ws-live-btn');
    shadowRoot.getElementById('ca-practice-launch').addEventListener('click', () => {
      if (getSettings().puzzleMode) {
        soundApi.showToast(shadowRoot, 'Exit puzzles to start Auto Play', true);
        return;
      }
      const fen = lastFEN || chessApi().START_FEN;
      if (analysisApi().resolveTerminalScore(fen)) {
        soundApi.showToast(shadowRoot, 'Game over. Open a new practice board in Analysis.', true);
        return;
      }
      // Snapshot once. Only the detached variation explorer receives moves.
      const result = loadImportedPGNOrFEN(shadowRoot, fen, 'fen', { deferAnalysis: true });
      if (!result.ok) return soundApi.showToast(shadowRoot, result.error, true);
      setAdvancedAnalysis(true, { startPractice: true });
      shadowRoot.getElementById('ca-main-scroll').scrollTop = 0;
    });
    if (wsLiveBtnEl) wsLiveBtnEl.addEventListener('click', () => setAdvancedAnalysis(false));
    const wsAnBtnEl = shadowRoot.getElementById('ca-ws-analysis-btn');
    if (wsAnBtnEl) wsAnBtnEl.addEventListener('click', () => setAdvancedAnalysis(true));
    const wsHistBtnEl = shadowRoot.getElementById('ca-ws-history-btn');
    if (wsHistBtnEl) wsHistBtnEl.addEventListener('click', () => setHistoryWorkspace(!historyViewActive));

    const anToolbarBtnEl = shadowRoot.getElementById('ca-analysis-toggle-btn');
    if (anToolbarBtnEl) anToolbarBtnEl.addEventListener('click', handleToggleAdvancedAnalysis);
    const anDrawerToggleEl = shadowRoot.getElementById('ca-an-toggle');
    if (anDrawerToggleEl) anDrawerToggleEl.addEventListener('click', handleToggleAdvancedAnalysis);

    shadowRoot.querySelectorAll('[data-analysis-deep-depth]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dd = parseInt(btn.dataset.analysisDeepDepth, 10);
        syncAndApply({ analysisDeepDepth: dd }, `Deep Depth: D${dd}`, true);
        if (getSettings().advancedAnalysis) refreshAnalysisPanel(shadowRoot);
      });
    });

    const anGraphToggleBtn = shadowRoot.getElementById('ca-an-graph-toggle');
    if (anGraphToggleBtn) {
      anGraphToggleBtn.addEventListener('click', () => {
        const nextVal = !(getSettings().analysisShowGraph !== false);
        syncAndApply({ analysisShowGraph: nextVal }, nextVal ? 'Eval Graph shown' : 'Eval Graph hidden', true);
        refreshAnalysisPanel(shadowRoot);
      refreshCoachPanel(shadowRoot);
      });
    }

    shadowRoot.querySelectorAll('[data-setting-graph-source]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const gs = btn.dataset.settingGraphSource;
        syncAndApply({ analysisGraphSource: gs }, `Graph: ${btn.textContent}`, true);
        if (getSettings().advancedAnalysis) refreshAnalysisPanel(shadowRoot);
      });
    });

    const anInsToggleBtn = shadowRoot.getElementById('ca-an-insights-toggle');
    if (anInsToggleBtn) {
      anInsToggleBtn.addEventListener('click', () => {
        const nextVal = !(getSettings().analysisShowInsights !== false);
        syncAndApply({ analysisShowInsights: nextVal }, nextVal ? 'Insights shown' : 'Insights hidden', true);
        refreshAnalysisPanel(shadowRoot);
      refreshCoachPanel(shadowRoot);
      });
    }

    // Milestone 9: Toolbar & Drawer AI Coach & Privacy listeners
    const coachToolbarToggleBtn = shadowRoot.getElementById('ca-coach-toggle-btn');
    if (coachToolbarToggleBtn) {
      coachToolbarToggleBtn.addEventListener('click', () => {
        const cur = getSettings();
        const nextVal = !(cur.aiCoachEnabled !== false);
        const next = syncAndApply({ aiCoachEnabled: nextVal }, nextVal ? 'AI Coach enabled' : 'AI Coach off', true);
        soundApi.playCue('toggle', next);
        refreshCoachPanel(shadowRoot);
      });
    }
    const coachDrawerToggleBtn = shadowRoot.getElementById('ca-coach-drawer-toggle');
    if (coachDrawerToggleBtn) {
      coachDrawerToggleBtn.addEventListener('click', () => {
        const nextVal = !(getSettings().aiCoachEnabled !== false);
        syncAndApply({ aiCoachEnabled: nextVal }, nextVal ? 'AI Coach enabled' : 'AI Coach off', true);
        refreshCoachPanel(shadowRoot);
      });
    }
    shadowRoot.querySelectorAll('[data-drawer-coach-level]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const lv = btn.dataset.drawerCoachLevel;
        coachLastAnswer = null;
        syncAndApply({ learningLevel: lv }, `Level: ${lv}`, true);
        refreshCoachPanel(shadowRoot);
      });
    });
    const coachQaDrawerToggleBtn = shadowRoot.getElementById('ca-coach-qa-drawer-toggle');
    if (coachQaDrawerToggleBtn) {
      coachQaDrawerToggleBtn.addEventListener('click', () => {
        const nextVal = !getSettings().coachModeEnabled;
        coachLastAnswer = null;
        syncAndApply({ coachModeEnabled: nextVal }, nextVal ? 'Coach Mode enabled' : 'Coach Mode off', true);
        refreshCoachPanel(shadowRoot);
      });
    }
    shadowRoot.querySelectorAll('[data-drawer-coach-detail]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dt = btn.dataset.drawerCoachDetail;
        syncAndApply({ explanationDetail: dt }, `Detail: ${dt}`, true);
        refreshCoachPanel(shadowRoot);
      });
    });
    const coachLlmToggleBtn = shadowRoot.getElementById('ca-coach-llm-toggle');
    if (coachLlmToggleBtn) {
      coachLlmToggleBtn.addEventListener('click', () => {
        const nextVal = !getSettings().llmProviderEnabled;
        syncAndApply({ llmProviderEnabled: nextVal }, nextVal ? 'Optional AI phrasing enabled' : 'Local-only explanations', true);
      });
    }
    const coachConsentToggleBtn = shadowRoot.getElementById('ca-coach-consent-toggle');
    if (coachConsentToggleBtn) {
      coachConsentToggleBtn.addEventListener('click', () => {
        const nextVal = !getSettings().externalAnalysisConsent;
        syncAndApply({ externalAnalysisConsent: nextVal }, nextVal ? 'External share consent granted' : 'External share consent declined', true);
      });
    }

    const anPanelEl = shadowRoot.getElementById('ca-analysis-panel');
    if (anPanelEl) {
      anPanelEl.addEventListener('click', (e) => {
        const hitId = (id) => (e.target.closest ? e.target.closest(`#${id}`) : null);

        const stepsBtn = e.target.closest?.('[data-review-steps]');
        if (hitId('ca-new-practice')) {
          loadImportedPGNOrFEN(shadowRoot, chessApi().START_FEN, 'fen');
          return;
        }
        if (hitId('ca-local-play')) { startLocalPlay(); return; }
        if (hitId('ca-empty-history')) { setHistoryWorkspace(true); return; }
        if (hitId('ca-empty-import')) {
          analysisIoOpen = true;
          refreshAnalysisPanel(shadowRoot);
          shadowRoot.getElementById('ca-an-pgn-file')?.click();
          return;
        }
        if (stepsBtn) {
          reviewSteps = stepsBtn.dataset.reviewSteps.split(',').map(Number);
          reviewView = 'guided';
          shadowRoot.getElementById('ca-main-scroll').scrollTop = 0;
          jumpToAnalysisPly(shadowRoot, reviewSteps[0]);
          return;
        }
        if (hitId('ca-review-back') || hitId('ca-review-finish') || hitId('ca-review-explore')) {
          reviewView = hitId('ca-review-explore') ? 'board' : 'summary';
          analysisIoOpen = false;
          shadowRoot.getElementById('ca-main-scroll').scrollTop = 0;
          refreshAnalysisPanel(shadowRoot);
          refreshBoardForCurrentContext(shadowRoot);
          return;
        }
        if (hitId('ca-an-deep-btn')) {
          triggerDeepAnalysis(shadowRoot);
          return;
        }
        if (hitId('ca-an-scan-btn')) {
          startOrStopGameScan(shadowRoot);
          return;
        }
        if (hitId('ca-accuracy-scan')) {
          startOrStopGameScan(shadowRoot, true);
          return;
        }
        if (hitId('ca-an-io-btn')) {
          analysisIoOpen = !analysisIoOpen;
          refreshAnalysisPanel(shadowRoot);
      refreshCoachPanel(shadowRoot);
          return;
        }
        if (hitId('ca-an-live-btn')) {
          returnToLiveGame(shadowRoot);
          return;
        }
        if (hitId('ca-an-exit-btn')) {
          setAdvancedAnalysis(false);
          return;
        }
        if (hitId('ca-an-first')) {
          jumpToAnalysisPly(shadowRoot, 0);
          return;
        }
        if (hitId('ca-an-prev')) {
          if (variationExplorer && !variationExplorer.isAtAnchor()) {
            variationExplorer.stepBack();
            if (variationExplorer.isAtAnchor()) variationExplorer = null;
            analyzeCurrentPosition(true);
          } else {
            const cur = gameCursor >= 0 ? gameCursor : gameMoves.length;
            jumpToAnalysisPly(shadowRoot, cur - 1);
          }
          return;
        }
        if (hitId('ca-an-next')) {
          if (variationExplorer && variationExplorer.getCursor() < variationExplorer.getLength() - 1) {
            variationExplorer.stepForward();
            analyzeCurrentPosition(true);
          } else {
            const cur = gameCursor >= 0 ? gameCursor : gameMoves.length;
            jumpToAnalysisPly(shadowRoot, cur + 1);
          }
          return;
        }
        if (hitId('ca-an-last')) {
          jumpToAnalysisPly(shadowRoot, gameMoves.length);
          return;
        }
        if (hitId('ca-an-step-pv')) {
          stepNextPVMove(shadowRoot);
          return;
        }
        if (hitId('ca-an-reset-var')) {
          resetVariationExplorer(shadowRoot);
          return;
        }
        if (hitId('ca-an-save-btn')) {
          saveCurrentGameToLibrary({ shadowRoot });
          return;
        }
        const gsEl = e.target.closest ? e.target.closest('[data-an-graph-source]') : null;
        if (gsEl) {
          syncAndApply({ analysisGraphSource: gsEl.dataset.anGraphSource }, null, true);
          refreshAnalysisPanel(shadowRoot);
          return;
        }
        const mgEl = e.target.closest ? e.target.closest('[data-an-multigame]') : null;
        if (mgEl && multiGameImports) {
          const gIdx = parseInt(mgEl.dataset.anMultigame, 10);
          const picked = multiGameImports[gIdx];
          if (picked) {
            loadImportedPGNOrFEN(shadowRoot, picked.rawPgn, 'pgn', { gameIndex: gIdx, closeIo: true });
            soundApi.showToast(shadowRoot, `Loaded Game ${gIdx + 1} (${picked.moves.length} plies)`, getSettings().notificationsEnabled);
          }
          return;
        }
        const varIdxEl = e.target.closest ? e.target.closest('[data-an-var-idx]') : null;
        if (varIdxEl && analysisApi()) {
          const activePlyNow = gameCursor >= 0 ? gameCursor : gameMoves.length;
          const mv = activePlyNow > 0 ? gameMoves[activePlyNow - 1] : null;
          const vIdx = parseInt(varIdxEl.dataset.anVarIdx, 10);
          const chosenVar = mv && mv.variations && mv.variations[vIdx];
          if (chosenVar && chosenVar.moves && chosenVar.moves.length > 0 && mv.fenBefore) {
            variationExplorer = analysisApi().createVariationExplorer(mv.fenBefore);
            for (const vm of chosenVar.moves) {
              variationExplorer.playMove(vm.uci || vm.san);
            }
            variationExplorer.jumpTo(1);
            lastLines = null;
            lastRawLines = null;
            resetCoachTransientState();
            analyzeCurrentPosition(true);
          }
          return;
        }
        if (hitId('ca-an-load-pgn') || hitId('ca-an-load-fen')) {
          const inp = shadowRoot.getElementById('ca-analysis-io-input');
          const forcedKind = hitId('ca-an-load-fen') ? 'fen' : 'pgn';
          const res = loadImportedPGNOrFEN(shadowRoot, inp ? inp.value : '', forcedKind);
          if (!res.ok) {
            soundApi.showToast(shadowRoot, res.error || 'Import failed', getSettings().notificationsEnabled);
          } else {
            soundApi.showToast(
              shadowRoot,
              res.kind === 'pgn' ? `Loaded PGN (${res.moveCount} plies)` : 'Loaded custom FEN',
              getSettings().notificationsEnabled
            );
          }
          return;
        }
        if (hitId('ca-an-copy-pgn') && chessApi()) {
          const pgnStr = chessApi().exportPGN({
            headers: gameHeaders,
            startFen: gameStartFen || chessApi().START_FEN,
            moves: gameMoves,
          });
          const inp = shadowRoot.getElementById('ca-analysis-io-input');
          if (inp) inp.value = pgnStr;
          try { navigator.clipboard?.writeText?.(pgnStr); } catch (_) {}
          soundApi.showToast(shadowRoot, 'PGN ready', getSettings().notificationsEnabled);
          return;
        }
        if (hitId('ca-an-copy-fen')) {
          const activeFen = getActiveAnalysisFEN() || lastFEN || (chessApi() ? chessApi().START_FEN : '');
          const inp = shadowRoot.getElementById('ca-analysis-io-input');
          if (inp) inp.value = activeFen;
          try { navigator.clipboard?.writeText?.(activeFen); } catch (_) {}
          soundApi.showToast(shadowRoot, 'FEN ready', getSettings().notificationsEnabled);
          return;
        }

        const plyEl = e.target.closest ? e.target.closest('[data-an-ply]') : null;
        if (plyEl) {
          const rawPly = (plyEl.dataset && plyEl.dataset.anPly) || (plyEl.getAttribute && plyEl.getAttribute('data-an-ply'));
          const ply = parseInt(rawPly, 10);
          if (!Number.isNaN(ply)) {
            if (reviewView === 'summary') reviewView = 'board';
            jumpToAnalysisPly(shadowRoot, ply);
          }
        }
      });

      anPanelEl.addEventListener('change', (e) => {
        if (e.target && e.target.id === 'ca-an-pgn-file' && e.target.files && e.target.files[0]) {
          const file = e.target.files[0];
          const reader = new FileReader();
          reader.onload = () => {
            const txt = String(reader.result || '');
            const res = loadImportedPGNOrFEN(shadowRoot, txt, 'pgn');
            if (!res.ok) {
              soundApi.showToast(shadowRoot, res.error || 'Invalid PGN file', getSettings().notificationsEnabled);
            } else {
              soundApi.showToast(
                shadowRoot,
                res.multiCount ? `Loaded 1/${res.multiCount} games (${res.moveCount} plies)` : `Loaded PGN (${res.moveCount} plies)`,
                getSettings().notificationsEnabled
              );
            }
          };
          reader.readAsText(file);
        }
      });
    }

    for (const id of ['ca-an-autosave-toggle', 'ca-history-autosave']) {
      const autoSaveToggleBtn = shadowRoot.getElementById(id);
      if (!autoSaveToggleBtn) continue;
      autoSaveToggleBtn.addEventListener('click', () => {
        const nextVal = !(getSettings().autoSaveCompletedGames !== false);
        syncAndApply({ autoSaveCompletedGames: nextVal }, nextVal ? 'Auto-save games on' : 'Auto-save games off', true);
      });
    }
    shadowRoot.querySelectorAll('[data-history-order]').forEach(btn => {
      btn.addEventListener('click', () => {
        syncAndApply({ librarySortOrder: btn.dataset.historyOrder }, null, true);
        if (historyViewActive) refreshHistoryPanel(shadowRoot);
      });
    });

    const histPanelEl = shadowRoot.getElementById('ca-history-panel');
    if (histPanelEl) {
      histPanelEl.addEventListener('click', async (e) => {
        const hitId = (id) => (e.target.closest ? e.target.closest(`#${id}`) : null);
        if (hitId('ca-lib-back')) {
          setHistoryWorkspace(false);
          return;
        }
        if (hitId('ca-lib-save-cur')) {
          const res = await saveCurrentGameToLibrary({ shadowRoot });
          if (res && !res.ok) soundApi.showToast(shadowRoot, res.error || 'Cannot save game', getSettings().notificationsEnabled);
          return;
        }
        const sortEl = e.target.closest ? e.target.closest('[data-lib-sort]') : null;
        if (sortEl) {
          syncAndApply({ librarySortOrder: sortEl.dataset.libSort }, null, true);
          refreshHistoryPanel(shadowRoot);
          return;
        }
        const openEl = e.target.closest ? e.target.closest('[data-lib-open]') : null;
        if (openEl) {
          await reopenSavedGameFromLibrary(shadowRoot, openEl.dataset.libOpen);
          return;
        }
        const delEl = e.target.closest ? e.target.closest('[data-lib-del]') : null;
        if (delEl && libraryApi()) {
          await libraryApi().deleteGame(delEl.dataset.libDel);
          refreshHistoryBadge(shadowRoot);
          refreshHistoryPanel(shadowRoot);
          soundApi.showToast(shadowRoot, 'Removed game from library', getSettings().notificationsEnabled);
        }
      });
      histPanelEl.addEventListener('input', (e) => {
        if (e.target && e.target.id === 'ca-lib-search') {
          librarySearchQuery = e.target.value || '';
          refreshHistoryPanel(shadowRoot);
        }
      });
      histPanelEl.addEventListener('keydown', (e) => {
        if (e.target && e.target.id === 'ca-lib-search') {
          e.stopPropagation();
        }
      });
    }

    const coachPanelEl = shadowRoot.getElementById('ca-coach-panel');
    if (coachPanelEl) {
      coachPanelEl.addEventListener('click', (e) => {
        const hitId = (id) => (e.target.closest ? e.target.closest(`#${id}`) : null);

        const plyEl = e.target.closest ? e.target.closest('[data-an-ply]') : null;
        if (plyEl) {
          const rawPly = (plyEl.dataset && plyEl.dataset.anPly) || (plyEl.getAttribute && plyEl.getAttribute('data-an-ply'));
          const ply = parseInt(rawPly, 10);
          if (!Number.isNaN(ply)) {
            if (!getSettings().advancedAnalysis) setAdvancedAnalysis(true, { jumpPly: ply });
            else jumpToAnalysisPly(shadowRoot, ply);
            return;
          }
        }

        const lvEl = e.target.closest ? e.target.closest('[data-coach-level]') : null;
        if (lvEl) {
          const lv = lvEl.dataset.coachLevel;
          syncAndApply({ learningLevel: lv }, null, true);
          coachLastAnswer = null;
          refreshCoachPanel(shadowRoot);
          return;
        }
        if (hitId('ca-coach-qa-toggle')) {
          const nextVal = !getSettings().coachModeEnabled;
          coachLastAnswer = null;
          syncAndApply({ coachModeEnabled: nextVal }, null, true);
          refreshCoachPanel(shadowRoot);
          return;
        }
        const actEl = e.target.closest ? e.target.closest('[data-coach-action]') : null;
        if (actEl && !actEl.disabled) {
          coachActionMode = actEl.dataset.coachAction;
          refreshCoachPanel(shadowRoot);
          return;
        }
        if (hitId('ca-coach-detail-toggle')) {
          const curDet = getSettings().explanationDetail === 'detailed' ? 'concise' : 'detailed';
          syncAndApply({ explanationDetail: curDet }, null, true);
          refreshCoachPanel(shadowRoot);
          return;
        }
        if (hitId('ca-coach-expand-btn')) {
          coachExpanded = !coachExpanded;
          refreshCoachPanel(shadowRoot);
          return;
        }
        if (hitId('ca-coach-run-engine')) {
          analyzeCurrentPosition(true);
          return;
        }
        const choiceEl = e.target.closest ? e.target.closest('[data-coach-choice]') : null;
        if (choiceEl) {
          coachSelectedChoiceUci = choiceEl.dataset.coachChoice;
          coachPanelEl.querySelectorAll('[data-coach-choice]').forEach((b) => {
            b.classList.toggle('ca-active', b.dataset.coachChoice === coachSelectedChoiceUci);
          });
          return;
        }
        if (hitId('ca-coach-submit-btn') && coachApi() && coachQuestionState) {
          const inp = shadowRoot.getElementById('ca-coach-reason-input');
          const reasonText = inp ? inp.value : '';
          coachLastAnswer = coachApi().evaluateCoachAnswer(coachQuestionState, {
            selectedUci: coachSelectedChoiceUci,
            reasoningText: reasonText,
          });
          coachExpanded = true;
          refreshCoachPanel(shadowRoot);
          return;
        }
        if (hitId('ca-coach-reveal-btn') && coachApi() && coachQuestionState) {
          coachSelectedChoiceUci = coachQuestionState.bestUci;
          coachLastAnswer = coachApi().evaluateCoachAnswer(coachQuestionState, {
            selectedUci: coachQuestionState.bestUci,
            reasoningText: '',
          });
          coachExpanded = true;
          refreshCoachPanel(shadowRoot);
          return;
        }
        const revTabEl = e.target.closest ? e.target.closest('[data-coach-review-tab]') : null;
        if (revTabEl) {
          coachReviewTab = revTabEl.dataset.coachReviewTab;
          refreshCoachPanel(shadowRoot);
        }
      });

      coachPanelEl.addEventListener('change', (e) => {
        if (e.target && e.target.id === 'ca-coach-cmp-a') {
          coachCompareIdxA = parseInt(e.target.value, 10) || 0;
          refreshCoachPanel(shadowRoot);
        } else if (e.target && e.target.id === 'ca-coach-cmp-b') {
          coachCompareIdxB = parseInt(e.target.value, 10) || 0;
          refreshCoachPanel(shadowRoot);
        }
      });

      coachPanelEl.addEventListener('keydown', (e) => {
        if (e.target && e.target.id === 'ca-coach-reason-input') {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            const sub = shadowRoot.getElementById('ca-coach-submit-btn');
            if (sub) sub.click();
          }
        }
      });
    }

    const blindBtnEl = shadowRoot.getElementById('ca-blind-toggle-btn');
    if (blindBtnEl) blindBtnEl.addEventListener('click', handleToggleBlindMode);
    const trBlindBtnEl = shadowRoot.getElementById('ca-train-blind-toggle');
    if (trBlindBtnEl) trBlindBtnEl.addEventListener('click', handleToggleBlindMode);

    const puzBtnEl = shadowRoot.getElementById('ca-puzzle-toggle-btn');
    if (puzBtnEl) puzBtnEl.addEventListener('click', handleTogglePuzzleMode);
    const trPuzBtnEl = shadowRoot.getElementById('ca-train-puzzle-toggle');
    if (trPuzBtnEl) trPuzBtnEl.addEventListener('click', handleTogglePuzzleMode);

    shadowRoot.querySelectorAll('[data-blind-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncAndApply({ blindPreset: btn.dataset.blindPreset }, null, true);
        refreshBlindModeView(shadowRoot);
      });
    });

    const trBlindCoordsBtn = shadowRoot.getElementById('ca-train-blind-coords');
    if (trBlindCoordsBtn) {
      trBlindCoordsBtn.addEventListener('click', () => {
        syncAndApply({ blindHideCoords: !getSettings().blindHideCoords }, null, true);
        refreshBlindModeView(shadowRoot);
      });
    }

    const trBlindArrowsBtn = shadowRoot.getElementById('ca-train-blind-arrows');
    if (trBlindArrowsBtn) {
      trBlindArrowsBtn.addEventListener('click', () => {
        syncAndApply({ blindHideArrows: !getSettings().blindHideArrows }, null, true);
        refreshBlindModeView(shadowRoot);
      });
    }

    const blindPanelEl = shadowRoot.getElementById('ca-blind-panel');
    if (blindPanelEl) {
      blindPanelEl.addEventListener('click', (e) => {
        const peekHit = e.target.closest ? e.target.closest('#ca-blind-peek-btn') : null;
        if (peekHit) {
          triggerBlindPeek(shadowRoot, 2000);
          return;
        }
        const kindBtn = e.target.closest ? e.target.closest('[data-blind-drill-kind]') : null;
        if (kindBtn) {
          startBlindDrill(shadowRoot, kindBtn.dataset.blindDrillKind);
          return;
        }
        const choiceBtn = e.target.closest ? e.target.closest('[data-blind-choice]') : null;
        if (choiceBtn && blindDrill && blindApi()) {
          const evalRes = blindApi().evaluateRecallAnswer(blindDrill, choiceBtn.dataset.blindChoice);
          if (evalRes) {
            blindStats.total++;
            if (evalRes.correct) { blindStats.correct++; blindStats.streak++; }
            else { blindStats.streak = 0; }
            blindLastResult = evalRes;
            refreshBlindModeView(shadowRoot);
          }
          return;
        }
        const nextHit = e.target.closest ? e.target.closest('#ca-blind-next-drill') : null;
        if (nextHit && blindDrill) {
          startBlindDrill(shadowRoot, blindDrill.kind);
        }
      });
    }

    shadowRoot.querySelectorAll('[data-puzzle-diff]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncAndApply({ puzzleDifficulty: btn.dataset.puzzleDiff }, null, true);
        if (getSettings().puzzleMode) startOrRefreshPuzzleMode(shadowRoot, true);
      });
    });

    shadowRoot.querySelectorAll('[data-puzzle-theme]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncAndApply({ puzzleTheme: btn.dataset.puzzleTheme }, null, true);
        if (getSettings().puzzleMode) startOrRefreshPuzzleMode(shadowRoot, true);
      });
    });

    const resetPuzStatsBtn = shadowRoot.getElementById('ca-train-reset-stats');
    if (resetPuzStatsBtn) {
      resetPuzStatsBtn.addEventListener('click', () => {
        syncAndApply({ puzzleStats: { solved: 0, failed: 0, streak: 0, bestStreak: 0, solvedIds: [], recent: [] } }, 'Puzzle stats cleared', true);
        if (getSettings().puzzleMode) refreshPuzzlePanel(shadowRoot);
      });
    }

    const puzPanelEl = shadowRoot.getElementById('ca-puzzle-panel');
    if (puzPanelEl) {
      puzPanelEl.addEventListener('submit', (e) => {
        if (e.target && e.target.id === 'ca-puzzle-form') {
          e.preventDefault();
          const inp = shadowRoot.getElementById('ca-puzzle-move-input');
          if (inp && inp.value.trim()) {
            const val = inp.value.trim();
            inp.value = '';
            handlePuzzleMoveAttempt(shadowRoot, val);
          }
        }
      });

      puzPanelEl.addEventListener('click', (e) => {
        const nextHit = e.target.closest ? e.target.closest('#ca-puzzle-next-btn') : null;
        if (nextHit) {
          startOrRefreshPuzzleMode(shadowRoot, true);
          return;
        }
        const fromBoardHit = e.target.closest ? e.target.closest('#ca-puzzle-from-board') : null;
        if (fromBoardHit && puzzlesApi()) {
          const liveFen = lastFEN || extractFEN();
          if (liveFen) {
            const custom = puzzlesApi().createSession(liveFen, { title: 'Live Board Puzzle' });
            if (custom) {
              puzzleSession = custom;
              puzzleSelectedSq = null;
              puzzleCustomOpen = false;
              updateMiniBoard(shadowRoot, puzzleSession.currentFen, puzzleBoardOrient());
              refreshPuzzlePanel(shadowRoot);
            }
          }
          return;
        }
        const customToggleHit = e.target.closest ? e.target.closest('#ca-puzzle-custom-btn') : null;
        if (customToggleHit) {
          puzzleCustomOpen = !puzzleCustomOpen;
          refreshPuzzlePanel(shadowRoot);
          return;
        }
        const loadFenHit = e.target.closest ? e.target.closest('#ca-puzzle-load-fen-btn') : null;
        if (loadFenHit && puzzlesApi()) {
          const fenVal = shadowRoot.getElementById('ca-puzzle-fen-input')?.value?.trim();
          const solVal = shadowRoot.getElementById('ca-puzzle-sol-input')?.value?.trim() || '';
          const created = puzzlesApi().createSession(fenVal, { solutionInput: solVal });
          if (created) {
            puzzleSession = created;
            puzzleSelectedSq = null;
            puzzleCustomOpen = false;
            updateMiniBoard(shadowRoot, puzzleSession.currentFen, puzzleBoardOrient());
            refreshPuzzlePanel(shadowRoot);
          } else {
            const fb = shadowRoot.getElementById('ca-puzzle-feedback');
            if (fb) fb.textContent = 'Invalid FEN string — please check piece placement and turn.';
          }
          return;
        }
        const hintHit = e.target.closest ? e.target.closest('#ca-puzzle-hint-btn') : null;
        if (hintHit && puzzleSession) {
          puzzleSession = { ...puzzleSession, usedHint: true, lastFeedback: `Hint: ${puzzleSession.hint}` };
          refreshPuzzlePanel(shadowRoot);
          return;
        }
        const solHit = e.target.closest ? e.target.closest('#ca-puzzle-sol-btn') : null;
        if (solHit && puzzleSession) {
          if (Array.isArray(puzzleSession.solution) && puzzleSession.solution.length > 0 && chessApi()) {
            const sans = chessApi().pvToSAN(puzzleSession.fen, puzzleSession.solution);
            puzzleSession = { ...puzzleSession, lastFeedback: `Solution: ${sans.join(' → ')}. ${puzzleSession.explanation || ''}` };
            refreshPuzzlePanel(shadowRoot);
          } else if (puzzleSession.isCustom) {
            activeRequestId++;
            puzzleCustomPendingReqId = activeRequestId;
            puzzlePendingCandidateMove = null;
            puzzleSession = { ...puzzleSession, lastFeedback: 'Asking Stockfish for the best move…' };
            refreshPuzzlePanel(shadowRoot);
            chrome.runtime.sendMessage({
              type: 'ANALYZE_FEN',
              fen: puzzleSession.currentFen,
              depth: 14,
              elo: 3600,
              multiPV: 1,
              hashMB: 16,
              requestId: puzzleCustomPendingReqId,
            }).catch(() => {});
          }
          return;
        }
        const resetHit = e.target.closest ? e.target.closest('#ca-puzzle-reset-btn') : null;
        if (resetHit && puzzleSession && puzzlesApi()) {
          const origCat = !puzzleSession.isCustom
            ? puzzlesApi().CATALOG.find((p) => p.id === puzzleSession.id)
            : null;
          puzzleSession = puzzlesApi().createSession(origCat || puzzleSession.fen, {
            title: puzzleSession.title,
            solutionInput: (puzzleSession.solution || []).join(' '),
          });
          puzzleSelectedSq = null;
          updateMiniBoard(shadowRoot, puzzleSession.currentFen, puzzleBoardOrient());
          refreshPuzzlePanel(shadowRoot);
        }
      });
    }

    shadowRoot.querySelectorAll('[data-setting-auto-analysis]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const isAuto = btn.dataset.settingAutoAnalysis === 'auto';
        syncAndApply({ autoAnalysis: isAuto }, isAuto ? 'Auto analysis' : 'Manual analysis', true);
        analyzeCurrentPosition(false);
      });
    });

    shadowRoot.querySelectorAll('[data-setting-multipv]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const multiPV = parseInt(btn.dataset.settingMultipv, 10);
        syncAndApply({ multiPV }, `MultiPV: ${multiPV}`, true);
        analyzeCurrentPosition(false);
      });
    });

    shadowRoot.querySelectorAll('[data-setting-hash]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const hashMB = parseInt(btn.dataset.settingHash, 10);
        syncAndApply({ hashMB }, `Hash: ${hashMB} MB`, true);
        analyzeCurrentPosition(false);
      });
    });

    // ── Settings Drawer Handlers ───────────────────────────────────────────
    shadowRoot.querySelectorAll('[data-setting-layout]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncAndApply({ layoutMode: btn.dataset.settingLayout }, `${btn.textContent} Mode`, true);
        refreshBoardForCurrentContext(shadowRoot);
        clampHostToViewport(host, container);
      });
    });

    shadowRoot.querySelectorAll('[data-setting-dock]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dock = btn.dataset.settingDock;
        syncAndApply({ dock }, `Docked ${dock.replace('-', ' ')}`, true);
      });
    });

    shadowRoot.querySelectorAll('[data-setting-theme]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncAndApply({ theme: btn.dataset.settingTheme }, `Theme: ${btn.textContent}`, true);
        refreshBoardForCurrentContext(shadowRoot);
      });
    });

    shadowRoot.querySelectorAll('[data-setting-accent]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncAndApply({ accentColor: btn.dataset.settingAccent }, `Accent: ${btn.textContent}`, true);
        refreshBoardForCurrentContext(shadowRoot);
      });
    });

    shadowRoot.querySelectorAll('[data-setting-density]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncAndApply({ panelDensity: btn.dataset.settingDensity }, `Density: ${btn.textContent}`, true);
        clampHostToViewport(host, container);
      });
    });

    const resetPosBtnEl = shadowRoot.getElementById('ca-reset-pos');
    if (resetPosBtnEl) {
      resetPosBtnEl.addEventListener('click', () => {
        syncAndApply({ dock: 'top-right', position: { x: null, y: null } }, 'Docked top-right', true);
      });
    }

    const wSlider = shadowRoot.getElementById('ca-width-slider');
    if (wSlider) {
      wSlider.addEventListener('input', (e) => {
        syncAndApply({ width: parseInt(e.target.value, 10) });
      });
      wSlider.addEventListener('change', (e) => {
        syncAndApply({ width: parseInt(e.target.value, 10) }, `Width: ${e.target.value}px`, true);
      });
    }

    const hSlider = shadowRoot.getElementById('ca-height-slider');
    if (hSlider) {
      hSlider.addEventListener('input', (e) => {
        syncAndApply({ height: parseInt(e.target.value, 10) });
      });
      hSlider.addEventListener('change', (e) => {
        syncAndApply({ height: parseInt(e.target.value, 10) }, `Height: ${e.target.value}px`, true);
      });
    }

    const hAutoBtn = shadowRoot.getElementById('ca-height-auto-btn');
    if (hAutoBtn) {
      hAutoBtn.addEventListener('click', () => {
        syncAndApply({ height: null }, 'Height: Auto', true);
        clampHostToViewport(host, container);
      });
    }

    shadowRoot.querySelectorAll('[data-setting-board-theme]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncAndApply({ boardTheme: btn.dataset.settingBoardTheme }, `Board: ${btn.textContent}`, true);
      });
    });

    const boardCoordsBtnEl = shadowRoot.getElementById('ca-board-coords-toggle');
    if (boardCoordsBtnEl) {
      boardCoordsBtnEl.addEventListener('click', () => {
        const nextVal = !(getSettings().boardShowCoords !== false);
        syncAndApply({ boardShowCoords: nextVal }, nextVal ? 'Coordinates shown' : 'Coordinates hidden', true);
        refreshBoardForCurrentContext(shadowRoot);
      });
    }

    const arrowsBtnEl = shadowRoot.getElementById('ca-arrows-toggle');
    if (arrowsBtnEl) {
      arrowsBtnEl.addEventListener('click', () => {
        const nextVal = !(getSettings().showArrows !== false);
        syncAndApply({ showArrows: nextVal }, nextVal ? 'Arrows shown' : 'Arrows hidden', true);
        refreshBoardForCurrentContext(shadowRoot);
      });
    }

    shadowRoot.querySelectorAll('[data-setting-arrow-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncAndApply({ arrowStyle: btn.dataset.settingArrowStyle }, `Arrows: ${btn.textContent}`, true);
        refreshBoardForCurrentContext(shadowRoot);
      });
    });

    const arrowOpSlider = shadowRoot.getElementById('ca-arrow-opacity-slider');
    if (arrowOpSlider) {
      arrowOpSlider.addEventListener('input', (e) => {
        syncAndApply({ arrowOpacity: parseInt(e.target.value, 10) / 100 });
        refreshBoardForCurrentContext(shadowRoot);
      });
      arrowOpSlider.addEventListener('change', (e) => {
        syncAndApply({ arrowOpacity: parseInt(e.target.value, 10) / 100 }, null, true);
        refreshBoardForCurrentContext(shadowRoot);
      });
    }

    const opSlider = shadowRoot.getElementById('ca-opacity-slider');
    if (opSlider) {
      opSlider.addEventListener('input', (e) => {
        syncAndApply({ opacity: parseInt(e.target.value, 10) / 100 });
      });
      opSlider.addEventListener('change', (e) => {
        syncAndApply({ opacity: parseInt(e.target.value, 10) / 100 }, null, true);
      });
    }

    const blSlider = shadowRoot.getElementById('ca-blur-slider');
    if (blSlider) {
      blSlider.addEventListener('input', (e) => {
        syncAndApply({ blur: parseInt(e.target.value, 10) });
      });
      blSlider.addEventListener('change', (e) => {
        syncAndApply({ blur: parseInt(e.target.value, 10) }, null, true);
      });
    }

    const soundToggle = shadowRoot.getElementById('ca-sound-toggle');
    if (soundToggle) {
      soundToggle.addEventListener('click', () => {
        const nextVal = !getSettings().soundEnabled;
        const next = syncAndApply({ soundEnabled: nextVal }, nextVal ? 'Sounds on' : 'Sounds off', true);
        if (nextVal) soundApi.playCue('toggle', next);
      });
    }

    const soundTestBtn = shadowRoot.getElementById('ca-sound-test');
    if (soundTestBtn) {
      soundTestBtn.addEventListener('click', () => {
        const cur = getSettings();
        const previewVol = Math.max(0.1, cur.soundVolume || 0.35);
        soundApi.playCue('ready', { ...cur, soundEnabled: true, soundVolume: previewVol }, true);
        soundApi.showToast(shadowRoot, `Cue preview (${Math.round(previewVol * 100)}%)`, cur.notificationsEnabled);
      });
    }

    shadowRoot.querySelectorAll('[data-setting-sound-scope]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncAndApply({ soundScope: btn.dataset.settingSoundScope }, `Cue scope: ${btn.textContent}`, true);
      });
    });

    const notifyToggle = shadowRoot.getElementById('ca-notify-toggle');
    if (notifyToggle) {
      notifyToggle.addEventListener('click', () => {
        const nextVal = !getSettings().notificationsEnabled;
        syncAndApply({ notificationsEnabled: nextVal }, null, true);
        if (nextVal) {
          soundApi.showToast(shadowRoot, 'Notifications enabled', true);
        } else if (soundApi.hideToast) {
          soundApi.hideToast(shadowRoot);
        }
      });
    }

    const volSlider = shadowRoot.getElementById('ca-volume-slider');
    if (volSlider) {
      volSlider.addEventListener('input', (e) => {
        syncAndApply({ soundVolume: parseInt(e.target.value, 10) / 100 });
      });
      volSlider.addEventListener('change', (e) => {
        const next = syncAndApply({ soundVolume: parseInt(e.target.value, 10) / 100 }, null, true);
        soundApi.playCue('toggle', next);
      });
    }

    const resetShortcutsBtn = shadowRoot.getElementById('ca-reset-shortcuts');
    if (resetShortcutsBtn && storageApi && typeof storageApi.resetShortcuts === 'function') {
      resetShortcutsBtn.addEventListener('click', () => {
        storageApi.resetShortcuts();
        const next = getSettings();
        applyVisualSettings(shadowRoot, host, container, next);
        syncSettingsDrawerUI(shadowRoot, next);
        soundApi.showToast(shadowRoot, 'Shortcuts reset to defaults', next.notificationsEnabled);
      });
    }

    const resetBtn = shadowRoot.getElementById('ca-reset-settings');
    if (resetBtn && storageApi) {
      resetBtn.addEventListener('click', () => {
        pageEngineMode = 'engine';
        const def = storageApi.reset();
        engineElo = def.elo;
        analysisDepth = def.depth;
        myMovesOnly = def.myMovesOnly;
        const eloSelEl = shadowRoot.getElementById('ca-elo-select');
        const depthSelEl = shadowRoot.getElementById('ca-depth-select');
        const myMovesEl = shadowRoot.getElementById('ca-mymoves-btn');
        const bestDepthEl = shadowRoot.getElementById('ca-best-depth');
        if (eloSelEl) {
          eloSelEl.value = String(engineElo);
          eloSelEl.classList.remove('ca-elo-limited');
        }
        if (depthSelEl) depthSelEl.value = String(analysisDepth);
        if (myMovesEl) myMovesEl.classList.toggle('ca-toggle-on', myMovesOnly);
        if (bestDepthEl) bestDepthEl.textContent = `D${analysisDepth}`;
        applyVisualSettings(shadowRoot, host, container, def);
        syncSettingsDrawerUI(shadowRoot, def);
        selectedSuggestionIdx = 0;
        selectedThreatId = null;
        currentQuizState = { revealed: false, guessResult: null, shuffledUcis: [] };
        blindDrill = null;
        blindLastResult = null;
        blindPeekUntil = 0;
        lastNeuralResult = null;
        lastNeuralFen = null;
        legacySnapshotCache = null;
        neuralPositionResults.clear();
        if (neuralHistoryInstance) neuralHistoryInstance.clear();
        neuralAnalyzeToken++;
        if (neuralApi()) neuralApi().stop();
        puzzleSession = null;
        puzzleSelectedSq = null;
        puzzleCustomOpen = false;
        gameScanActive = false;
        gameScanQueue = [];
        historyViewActive = false;
        multiGameImports = null;
        librarySearchQuery = '';
        variationExplorer = null;
        varSelectedSq = null;
        coachActionMode = 'auto';
        coachReviewTab = 'summary';
        coachExpanded = false;
        resetCoachTransientState();
        refreshBlindModeView(shadowRoot);
        startOrRefreshPuzzleMode(shadowRoot, false);
        refreshThreatDetection(shadowRoot, lastFEN);
        refreshSuggestionView(shadowRoot, lastFEN);
        refreshAnalysisPanel(shadowRoot);
        refreshHistoryPanel(shadowRoot);
        refreshCoachPanel(shadowRoot);
        refreshBoardForCurrentContext(shadowRoot);
        soundApi.showToast(shadowRoot, 'Preferences reset', def.notificationsEnabled);
        analyzeCurrentPosition(false);
      });
    }

    // Interactive shortcut rebinding with duplicate-conflict resolution
    shadowRoot.querySelectorAll('[data-shortcut-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!shortcutsApi) return;
        const action = btn.dataset.shortcutAction;
        btn.classList.add('ca-recording');
        btn.textContent = 'Press keys…';
        if (activeShortcutManager) activeShortcutManager.setCapturing(true);

        const onCapture = (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (e.key === 'Escape') {
            cleanup();
            syncSettingsDrawerUI(shadowRoot, getSettings());
            return;
          }
          const combo = shortcutsApi.eventToCombo(e);
          if (!combo) return;
          cleanup();
          const cur = { ...getSettings().shortcuts };
          const conflict = typeof shortcutsApi.findConflict === 'function'
            ? shortcutsApi.findConflict(cur, action, combo)
            : null;
          if (conflict) {
            cur[conflict] = cur[action] || '';
          }
          cur[action] = combo;
          const toast = conflict ? `Swapped ${combo} (from ${conflict})` : `Shortcut: ${combo}`;
          syncAndApply({ shortcuts: cur }, toast, true);
        };

        const cleanup = () => {
          btn.classList.remove('ca-recording');
          document.removeEventListener('keydown', onCapture, true);
          if (activeShortcutManager) activeShortcutManager.setCapturing(false);
        };

        document.addEventListener('keydown', onCapture, true);
      });
    });

    // Global keyboard shortcut manager with input-focus protection
    if (shortcutsApi) {
      if (activeShortcutManager) activeShortcutManager.destroy();
      activeShortcutManager = shortcutsApi.createShortcutManager(
        () => getSettings().shortcuts,
        {
          togglePanel: () => toggleUI(container),
          toggleCompact: toggleCompactMode,
          flipBoard: doFlip,
          minimizePanel: toggleMinimizeState,
          pinPanel: togglePinState,
          analyzeNow: () => analyzeCurrentPosition(true),
          stopAnalysis: () => stopCurrentAnalysis(),
          toggleSuggest: handleToggleSuggestionMode,
          toggleThreats: handleToggleThreatDetection,
          toggleAnalysis: handleToggleAdvancedAnalysis,
        }
      );
    }

    // Live cross-tab synchronization when preferences update in another Chrome tab
    if (storageApi && typeof storageApi.subscribe === 'function') {
      storageApi.subscribe((next, meta) => {
        if (!meta || !meta.external) return;
        next = { ...next, engineMode: pageEngineMode };
        const changed = Array.isArray(meta.changedKeys) ? meta.changedKeys : null;
        engineElo = next.elo;
        analysisDepth = next.depth;
        myMovesOnly = next.myMovesOnly;
        const eloSelEl = shadowRoot.getElementById('ca-elo-select');
        const depthSelEl = shadowRoot.getElementById('ca-depth-select');
        const myMovesEl = shadowRoot.getElementById('ca-mymoves-btn');
        const bestDepthEl = shadowRoot.getElementById('ca-best-depth');
        if (eloSelEl) {
          eloSelEl.value = String(engineElo);
          eloSelEl.classList.toggle('ca-elo-limited', engineElo < 3600);
        }
        if (depthSelEl) depthSelEl.value = String(analysisDepth);
        if (myMovesEl) myMovesEl.classList.toggle('ca-toggle-on', myMovesOnly);
        if (bestDepthEl && normalizeEngineMode(next.engineMode) !== 'neural') {
          bestDepthEl.textContent = `D${analysisDepth}`;
        }
        applyVisualSettings(shadowRoot, host, container, next);
        syncSettingsDrawerUI(shadowRoot, next);
        if (changed && changed.includes('neuralModelVersion')) {
          const nextVer = next.neuralModelVersion === 'v1' ? 'v1' : 'v2c';
          if (normalizeEngineMode(next.engineMode) === 'neural') {
            clearTimeout(analysisWatchdog);
            activeRequestId++;
            chrome.runtime.sendMessage({ type: 'STOP_ENGINE', requestId: activeRequestId }).catch(() => {});
            lastLines = null;
            lastRawLines = null;
            lastAnalyzedFEN = null;
            if (changed.includes('neuralModelVersion')) {
              lastNeuralResult = null;
              lastNeuralFen = null;
            }
            if (neuralApi()) {
              neuralApi().init({ modelVersion: nextVer, force: changed.includes('neuralModelVersion') }).catch(() => {});
            }
          } else {
            neuralAnalyzeToken++;
            if (neuralApi()) {
              neuralApi().stop();
              if (changed.includes('neuralModelVersion')) {
                neuralApi().setModelKey(nextVer, { restartNow: false }).catch(() => {});
              }
            }
            lastNeuralResult = null;
            lastNeuralFen = null;
            renderNeuralPanel(shadowRoot, null);
          }
          analyzeCurrentPosition(false);
        }
        const needsBoardRefresh = !changed || changed.some((k) =>
          ['playerColor', 'boardOrientation', 'boardTheme', 'boardShowCoords', 'showArrows', 'arrowStyle', 'arrowOpacity', 'accentColor', 'blindMode', 'blindPreset', 'puzzleMode', 'advancedAnalysis', 'layoutMode', 'width', 'height'].includes(k)
        );
        if (needsBoardRefresh) {
          refreshBoardForCurrentContext(shadowRoot);
        }
        const needsAnalysisRefresh = !changed || changed.some((k) =>
          ['advancedAnalysis', 'analysisDeepDepth', 'analysisShowGraph', 'analysisShowInsights', 'analysisGraphSource', 'neuralModelVersion', 'puzzleMode', 'playerColor', 'elo', 'depth'].includes(k)
        );
        if (needsAnalysisRefresh) {
          refreshAnalysisPanel(shadowRoot);
        }
        const needsCoachRefresh = !changed || changed.some((k) =>
          ['aiCoachEnabled', 'learningLevel', 'coachModeEnabled', 'explanationDetail', 'llmProviderEnabled', 'externalAnalysisConsent', 'neuralModelVersion', 'advancedAnalysis', 'puzzleMode', 'playerColor', 'elo', 'depth'].includes(k)
        );
        if (needsCoachRefresh) {
          refreshCoachPanel(shadowRoot);
        }
        if (!changed || changed.includes('playerColor') || changed.includes('myMovesOnly')) {
          lastEffectiveColor = detectPlayerColor();
          analyzeCurrentPosition(false);
        }
      });
    }

    // ── Make the panel draggable (with pin guard & viewport clamping) ──────
    const headerEl = shadowRoot.querySelector('.ca-header');
    if (headerEl) {
      let isDragging = false;
      let dragOffsetX = 0;
      let dragOffsetY = 0;

      headerEl.addEventListener('mousedown', (e) => {
        if (e.target.closest('button, select')) return;
        if (getSettings().pinned) return;

        isDragging = true;
        const rect = host.getBoundingClientRect();
        dragOffsetX = e.clientX - rect.left;
        dragOffsetY = e.clientY - rect.top;
        headerEl.style.cursor = 'grabbing';
        e.preventDefault();
      });

      document.addEventListener('mousemove', (e) => {
        if (!isDragging) return;
        const rect = host.getBoundingClientRect();
        const margin = 8;
        const maxLeft = Math.max(margin, window.innerWidth - rect.width - margin);
        const maxTop = Math.max(margin, window.innerHeight - rect.height - margin);
        const nextLeft = Math.min(maxLeft, Math.max(margin, e.clientX - dragOffsetX));
        const nextTop = Math.min(maxTop, Math.max(margin, e.clientY - dragOffsetY));

        host.style.left = `${Math.round(nextLeft)}px`;
        host.style.top = `${Math.round(nextTop)}px`;
        host.style.right = 'auto';
        host.style.bottom = 'auto';
      });

      document.addEventListener('mouseup', () => {
        if (!isDragging) return;
        isDragging = false;
        headerEl.style.cursor = getSettings().pinned ? 'default' : 'grab';

        // Corner snap within 24px of any corner, otherwise persist free coordinates
        const rect = host.getBoundingClientRect();
        const snap = 28;
        const nearLeft = rect.left <= snap;
        const nearRight = window.innerWidth - rect.right <= snap;
        const nearTop = rect.top <= snap;
        const nearBottom = window.innerHeight - rect.bottom <= snap;

        if (nearTop && nearLeft) {
          syncAndApply({ dock: 'top-left' }, 'Docked top-left', true);
        } else if (nearTop && nearRight) {
          syncAndApply({ dock: 'top-right' }, 'Docked top-right', true);
        } else if (nearBottom && nearLeft) {
          syncAndApply({ dock: 'bottom-left' }, 'Docked bottom-left', true);
        } else if (nearBottom && nearRight) {
          syncAndApply({ dock: 'bottom-right' }, 'Docked bottom-right', true);
        } else {
          updateSettings({
            dock: 'free',
            position: { x: Math.round(rect.left), y: Math.round(rect.top) },
          }, true);
          syncSettingsDrawerUI(shadowRoot, getSettings());
        }
      });
    }

    // ── True Two-Dimensional Panel Resizing (All 4 Edges + 4 Corners) ──────
    const resizeHandles = shadowRoot.querySelectorAll('[data-resize-dir]');
    if (resizeHandles && resizeHandles.length > 0) {
      let resizeSession = null;

      const finishResize = () => {
        if (!resizeSession) return;
        const sess = resizeSession;
        resizeSession = null;
        container.classList.remove('ca-resizing');
        if (!sess.active) return;

        const rect = container.getBoundingClientRect ? container.getBoundingClientRect() : null;
        const hostRect = host.getBoundingClientRect ? host.getBoundingClientRect() : rect;
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const maxW = Math.min(520, vw - 16);
        const maxH = Math.min(860, vh - 16);
        const finalWidth = Math.round(Math.min(maxW, Math.max(280, (rect && rect.width) || sess.curWidth)));
        const finalHeight = sess.touchesH
          ? Math.round(Math.min(maxH, Math.max(260, (rect && rect.height) || sess.curHeight)))
          : getSettings().height;

        const patch = { width: finalWidth };
        if (sess.touchesH) patch.height = finalHeight;

        const curDock = sess.startDock;
        const anchoredEdgeMoved =
          (curDock === 'free') ||
          (curDock.includes('left') && sess.dir.includes('w')) ||
          (curDock.includes('right') && sess.dir.includes('e')) ||
          (curDock.includes('top') && sess.dir.includes('n')) ||
          (curDock.includes('bottom') && sess.dir.includes('s'));

        if (anchoredEdgeMoved && hostRect) {
          patch.dock = 'free';
          patch.position = {
            x: Math.round(Math.max(8, Math.min(vw - finalWidth - 8, hostRect.left))),
            y: Math.round(Math.max(8, Math.min(vh - (finalHeight || hostRect.height || 300) - 8, hostRect.top))),
          };
        }

        syncAndApply(patch, null, true);
      };

      resizeHandles.forEach((hEl) => {
        hEl.addEventListener('mousedown', (e) => {
          if (e.button !== 0 && e.button !== undefined) return;
          if (e.target && e.target.closest && e.target.closest('button, input, select, textarea, a')) return;
          const st = getSettings();
          if (st.pinned || st.minimized) return;

          const dir = (hEl.dataset && hEl.dataset.resizeDir) || 'se';
          const rect = (host.getBoundingClientRect && host.getBoundingClientRect()) ||
            (container.getBoundingClientRect && container.getBoundingClientRect()) ||
            { left: 16, top: 16, right: 352, bottom: 556, width: 336, height: 540 };
          const cRect = (container.getBoundingClientRect && container.getBoundingClientRect()) || rect;
          resizeSession = {
            dir,
            touchesW: dir.includes('e') || dir.includes('w'),
            touchesH: dir.includes('n') || dir.includes('s'),
            startX: e.clientX,
            startY: e.clientY,
            startLeft: rect.left,
            startTop: rect.top,
            startRight: rect.right || (rect.left + cRect.width),
            startBottom: rect.bottom || (rect.top + cRect.height),
            startWidth: cRect.width || st.width || 336,
            startHeight: cRect.height || st.height || 540,
            curWidth: cRect.width || st.width || 336,
            curHeight: cRect.height || st.height || 540,
            startDock: st.dock || 'top-right',
            active: false,
          };
          e.preventDefault();
          e.stopPropagation();
        });
      });

      document.addEventListener('mousemove', (e) => {
        if (!resizeSession) return;
        const s = resizeSession;
        const dx = e.clientX - s.startX;
        const dy = e.clientY - s.startY;
        if (!s.active) {
          if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
          s.active = true;
          container.classList.add('ca-resizing');
        }

        const margin = 8;
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const maxW = Math.min(520, vw - margin * 2);
        const maxH = Math.min(860, vh - margin * 2);

        let nextW = s.startWidth;
        let nextH = s.touchesH ? s.startHeight : getSettings().height;
        let nextLeft = s.startLeft;
        let nextTop = s.startTop;

        if (s.dir.includes('e')) {
          const capRight = Math.min(maxW, Math.max(280, vw - margin - s.startLeft));
          nextW = Math.round(Math.min(capRight, Math.max(280, s.startWidth + dx)));
        } else if (s.dir.includes('w')) {
          const capLeft = Math.min(maxW, Math.max(280, s.startRight - margin));
          nextW = Math.round(Math.min(capLeft, Math.max(280, s.startWidth - dx)));
          nextLeft = s.startRight - nextW;
        }

        if (s.dir.includes('s')) {
          const capBottom = Math.min(maxH, Math.max(260, vh - margin - s.startTop));
          nextH = Math.round(Math.min(capBottom, Math.max(260, s.startHeight + dy)));
        } else if (s.dir.includes('n')) {
          const capTop = Math.min(maxH, Math.max(260, s.startBottom - margin));
          nextH = Math.round(Math.min(capTop, Math.max(260, s.startHeight - dy)));
          nextTop = s.startBottom - nextH;
        }

        s.curWidth = nextW;
        if (s.touchesH) s.curHeight = nextH;

        container.style.setProperty('--ca-panel-width', `${nextW}px`);
        if (s.touchesH) {
          container.style.setProperty('--ca-panel-height', `${nextH}px`);
        }
        applyResponsiveBands(container, nextW, s.touchesH ? nextH : getSettings().height);

        if (host && (s.dir.includes('w') || s.dir.includes('n') || s.startDock === 'free')) {
          host.style.left = `${Math.round(nextLeft)}px`;
          host.style.top = `${Math.round(nextTop)}px`;
          host.style.right = 'auto';
          host.style.bottom = 'auto';
        }
        clampHostToViewport(host, container);
      });

      document.addEventListener('mouseup', finishResize);
      window.addEventListener('blur', finishResize);
    }

    // ── Viewport resize protection ─────────────────────────────────────────
    window.addEventListener('resize', () => {
      clampHostToViewport(host, container);
    });
  }

  // ===========================================================================
  // MESSAGE HANDLING — Receive engine results
  // ===========================================================================

  function handleEngineAnalysisPayload(data, settings, fromCache = false) {
    const ui = window.__chessAssistantUI;
    if (!ui || !data) return;

    const currentFen = getActiveAnalysisFEN() || lastFEN || data.fen;
    const playerColor = detectPlayerColor();
    const boardOrientation = resolveBoardOrientation();
    const sideToMove = currentFen && currentFen.split(' ')[1] === 'b' ? 'black' : 'white';
    const isDetached = isViewingDetachedAnalysis();
    const completion = (!isDetached && gameSource === 'live') ? detectGameCompletion(currentFen) : { ended: false };
    const isReviewContext = isDetached || settings.advancedAnalysis || gameSource !== 'live' || !!completion.ended;
    const wasDeep = analysisDeepPending;
    analysisDeepPending = false;

    // Confirm My Turn gating hasn't changed while live search was in flight
    if (!fromCache && !isReviewContext && !wasDeep && myMovesOnly && sideToMove !== playerColor) {
      return;
    }

    // Handle terminal positions (checkmate / stalemate)
    if (!data.bestMove || data.bestMove === '(none)') {
      lastLines = null;
      lastRawLines = null;
      currentSuggestions = null;
      ui.updateArrows([], boardOrientation);

      const chess = chessApi();
      const anApi = analysisApi();
      const termCheckmate = !!(chess && currentFen && chess.isCheckmate(currentFen));
      const termStalemate = !!(chess && currentFen && chess.isStalemate(currentFen));
      const termScore = (anApi && typeof anApi.resolveTerminalScore === 'function' && currentFen)
        ? anApi.resolveTerminalScore(currentFen)
        : (data.lines?.[0]?.score || null);

      const resolvedCompletion = termCheckmate || termStalemate
        ? detectGameCompletion(currentFen)
        : completion;

      if (!fromCache && getEvalCache() && currentFen && termScore) {
        getEvalCache().set(currentFen, { elo: 3600, depth: 0, multiPV: 1, engineSource: 'stockfish' }, {
          engineSource: 'stockfish',
          bestMove: '(none)',
          lines: [{ rank: 1, depth: 0, score: termScore, pv: [] }],
          depth: 0,
          multiPV: 1,
        });
      }

      if (termScore) {
        ui.updateEval(termScore);
      } else {
        const fallbackMateScore = data.lines?.[0]?.score;
        if (fallbackMateScore) ui.updateEval(fallbackMateScore);
      }

      refreshThreatDetection(ui.shadowRoot, currentFen);
      refreshSuggestionView(ui.shadowRoot, currentFen);
      refreshAnalysisPanel(ui.shadowRoot);

      const isCheckmate = termCheckmate || (termScore && termScore.type === 'mate' && termScore.value === 0);
      const winnerSide = isCheckmate
        ? ((termScore && termScore.winner === 'white') || sideToMove === 'black' ? 'White' : 'Black')
        : null;
      const statusText = isCheckmate
        ? `Checkmate — ${winnerSide} wins`
        : (termStalemate ? 'Stalemate — Draw' : 'Game Over — Terminal position');

      ui.setStatus(statusText, false);
      showTerminalAnalysisCard(ui.shadowRoot, {
        ...resolvedCompletion,
        label: resolvedCompletion.label || statusText,
      });
      setBestMoveSummary(ui.shadowRoot, {
        evalText: isCheckmate ? (winnerSide === 'White' ? '+M#' : '-M#') : (termStalemate ? '0.0' : '½'),
        moveText: isCheckmate
          ? `${winnerSide} Wins (${winnerSide === 'White' ? '1-0' : '0-1'})`
          : (termStalemate ? 'Stalemate (½-½)' : 'Game Over'),
        depthText: isCheckmate ? 'MATE' : (termStalemate ? 'DRAW' : 'END'),
        tone: isCheckmate ? (winnerSide === 'White' ? 'pos' : 'neg') : 'neutral',
      });
      return;
    }

    // Validate move ownership and legality against the current FEN
    const validLines = (data.lines || []).filter(
      (l) => l && l.pv && l.pv[0] && (!currentFen || isMoveLegalForFEN(currentFen, l.pv[0]))
    );
    const bestMoveLegal = !currentFen || isMoveLegalForFEN(currentFen, data.bestMove);

    if (!bestMoveLegal && validLines.length === 0) {
      console.warn('[Chess Assistant] Rejected illegal/stale engine bestMove:', data.bestMove, 'for FEN:', currentFen);
      return;
    }

    const fallbackScore = data.score || data.lines?.[0]?.score || { type: 'cp', value: 0 };
    const fallbackDepth = data.depth || data.lines?.[0]?.depth || analysisDepth;
    const effectiveBestMove = bestMoveLegal ? data.bestMove : validLines[0].pv[0];
    const rawLines = validLines.length > 0
      ? validLines
      : [{ rank: 1, pv: [effectiveBestMove], score: fallbackScore, depth: fallbackDepth }];

    // Store raw normalized Stockfish evaluation in cache for instant reuse across history/variations
    if (!fromCache && getEvalCache() && currentFen) {
      const reqElo = (lastAnalyzeRequest && lastAnalyzeRequest.elo) || engineElo;
      const reqDepth = rawLines[0]?.depth || fallbackDepth;
      const reqMpv = (lastAnalyzeRequest && lastAnalyzeRequest.multiPV) || rawLines.length;
      getEvalCache().set(currentFen, { elo: reqElo, depth: reqDepth, multiPV: reqMpv, engineSource: 'stockfish' }, {
        engineSource: 'stockfish',
        bestMove: effectiveBestMove,
        lines: rawLines,
        depth: reqDepth,
        multiPV: reqMpv,
        completeFirst: Boolean(data.completeFirst),
        isCompleteMultiPV: typeof data.isCompleteMultiPV === 'boolean' ? data.isCompleteMultiPV : (rawLines.length >= reqMpv),
      });
    }

    const isHumanMode = !wasDeep && (settings.engineMode || 'engine') === 'human' && !!humanApi();
    const bestLabelEl = ui.shadowRoot ? ui.shadowRoot.getElementById('ca-best-label') : null;

    let chosenMove = effectiveBestMove;
    let displayLines = rawLines;
    let humanMeta = null;
    let engineStyleLabel = '';
    if (!wasDeep && activeEngineStyle(settings)) {
      const api = humanApi();
      const pick = api?.selectEngineStyleLine(currentFen, rawLines, settings.engineStyle);
      if (pick) {
        engineStyleLabel = api.getStyleProfile(settings.engineStyle).label;
        chosenMove = pick.pv[0];
        displayLines = [pick, ...rawLines.filter(line => line !== pick)]
          .slice(0, settings.multiPV || 3).map((line, i) => ({ ...line, rank: i + 1 }));
      }
    }

    if (isHumanMode) {
      const hApi = humanApi();
      const targetHumanElo = hApi.normalizeElo(settings.humanElo);
      const decision = hApi.selectHumanMove(currentFen, rawLines, {
        elo: targetHumanElo,
        style: settings.humanStyle,
        blunderGuard: settings.humanBlunderGuard !== false,
      });
      if (decision && decision.selectedMove && (!currentFen || isMoveLegalForFEN(currentFen, decision.selectedMove))) {
        chosenMove = decision.selectedMove;
        displayLines = decision.lines && decision.lines.length > 0 ? decision.lines : rawLines;
        humanMeta = decision.meta;
      }
    }

    if (bestLabelEl) {
      bestLabelEl.textContent = settings.puzzleMode ? 'Puzzle' : (humanMeta ? 'Human Move' : engineStyleLabel ? engineStyleLabel + ' move' : 'Best Move');
    }

    lastAnalyzedFEN = currentFen || null;
    queueLocalMove(currentFen, chosenMove, isHumanMode ? 'human' : 'engine');
    lastRawLines = rawLines;
    lastLines = displayLines || null;

    const positionScore = rawLines?.[0]?.score || displayLines?.[0]?.score;
    if (positionScore) {
      ui.updateEval(positionScore);
    }

    if (suggestionsApi()) {
      refreshSuggestionView(ui.shadowRoot, currentFen);
    } else {
      if (displayLines && displayLines.length > 0) {
        ui.updateArrows(displayLines, boardOrientation);
      }
      if (displayLines) {
        ui.updatePVLines(displayLines, currentFen);
      }
    }

    refreshThreatDetection(ui.shadowRoot, currentFen);
    refreshAnalysisPanel(ui.shadowRoot);

    const depth = displayLines?.[0]?.depth ?? rawLines?.[0]?.depth;
    const depthStr = depth != null ? `D${depth}` : 'Complete';
    const eloLabel = engineElo >= 3600 ? 'Max' : String(engineElo);
    const sanBest = formatMoveLabel(currentFen, chosenMove);
    if (humanMeta) {
      const fbTag = humanMeta.fallbackActivated ? ' · Fallback' : '';
      updateEngineCenterState('ready', `${depthStr} · Human ${sanBest}${fbTag}`);
      ui.setStatus(`Human (Lichess ~${humanMeta.elo} · ${humanMeta.styleLabel}${fbTag}) — ${sanBest}`, 'active');
    } else if (engineStyleLabel) {
      updateEngineCenterState('ready', depthStr + ' · ' + engineStyleLabel + ' ' + sanBest);
      ui.setStatus(depthStr + ' · ' + eloLabel + ' · ' + engineStyleLabel + ' — ' + sanBest, 'active');
    } else if (wasDeep) {
      updateEngineCenterState('ready', `Deep ${depthStr} · ${sanBest}`);
      ui.setStatus(`Deep ${depthStr} · ${sanBest}`, 'active');
    } else if (fromCache) {
      updateEngineCenterState('ready', `Cached ${depthStr} · ${sanBest}`);
      ui.setStatus(`Cached ${depthStr} · ${sanBest}`, 'active');
    } else {
      updateEngineCenterState('ready', `${depthStr} · ${sanBest}`);
      ui.setStatus(`${depthStr} · MPV ${settings.multiPV || 3} · ${eloLabel} — ${sanBest}`, 'active');
    }
    if (!fromCache) soundApi.playCue('result');
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'ENGINE_READY' && window.__chessAssistantUI) {
      const s = getSettings();
      if (normalizeEngineMode(s.engineMode) === 'neural') {
        return false;
      }
      const eloLabel = engineElo >= 3600 ? 'Max' : String(engineElo);
      const isHumanMode = s.engineMode === 'human' && !!humanApi();
      const readyLabel = isHumanMode
        ? `Human Mode (Lichess ~${humanApi().normalizeElo(s.humanElo)}) ready`
        : `Engine ready · MPV ${s.multiPV || 3} · ${eloLabel}`;
      updateEngineCenterState('ready');
      window.__chessAssistantUI.setStatus(readyLabel, 'active');
      soundApi.playCue('ready');
      if (lastFEN && s.autoAnalysis !== false && !(s.puzzleMode && puzzleSession)) {
        analyzeCurrentPosition(false);
      }
    }

    if (message.type === 'ENGINE_ERROR' && window.__chessAssistantUI) {
      if (normalizeEngineMode(getSettings().engineMode) === 'neural') {
        return false;
      }
      clearTimeout(analysisWatchdog);
      const errMsg = (message.data && message.data.message) || 'Engine error';
      updateEngineCenterState('error', errMsg);
      window.__chessAssistantUI.setStatus(`Error: ${errMsg}`, 'error');
    }

    if (message.type === 'ENGINE_RESULT' && window.__chessAssistantUI) {
      const data = message.data;
      if (!data) {
        console.warn('[Chess Assistant] ENGINE_RESULT received but data is missing');
        return;
      }

      // Handle Stockfish evaluation triggered specifically for an open Custom FEN puzzle
      if (puzzleCustomPendingReqId != null && data.requestId === puzzleCustomPendingReqId && getSettings().puzzleMode && puzzleSession) {
        const pUi = window.__chessAssistantUI;
        puzzleCustomPendingReqId = null;
        if (data.fen && fenPositionKey(data.fen) !== fenPositionKey(puzzleSession.currentFen)) return;
        const engineBest = data.bestMove && data.bestMove !== '(none)' ? data.bestMove : null;
        puzzleSession.customEngineBestMove = engineBest;
        if (puzzlePendingCandidateMove && engineBest && puzzlesApi()) {
          const tryMove = puzzlePendingCandidateMove;
          puzzlePendingCandidateMove = null;
          handlePuzzleMoveAttempt(pUi.shadowRoot, tryMove);
        } else if (engineBest) {
          const san = formatMoveLabel(puzzleSession.currentFen, engineBest);
          puzzleSession = { ...puzzleSession, lastFeedback: `Engine choice: ${san}. Play it on the board or click Next!` };
          refreshPuzzlePanel(pUi.shadowRoot);
        }
        return;
      }

      // Background whole-game scan step result handling
      if (gameScanActive && gameScanSource === 'stockfish' && gameScanReqId != null && data.requestId === gameScanReqId) {
        const scannedFen = gameScanQueue.shift();
        if (scannedFen && getEvalCache() && data.lines && data.lines.length > 0) {
          getEvalCache().set(scannedFen, { elo: 3600, depth: data.lines[0]?.depth || 12, multiPV: 1, engineSource: 'stockfish' }, {
            engineSource: 'stockfish',
            bestMove: data.bestMove,
            lines: data.lines,
            depth: data.lines[0]?.depth || 12,
            multiPV: 1,
          });
        }
        runNextGameScanStep(window.__chessAssistantUI.shadowRoot);
        return;
      }

      // 1) Stale request / FEN rejection
      if (data.requestId != null && data.requestId !== activeRequestId) {
        console.warn('[Chess Assistant] Ignoring stale ENGINE_RESULT requestId:', data.requestId, 'active:', activeRequestId);
        return;
      }
      const targetFen = getActiveAnalysisFEN() || lastFEN;
      if (data.fen && targetFen && fenPositionKey(data.fen) !== fenPositionKey(targetFen)) {
        console.warn('[Chess Assistant] Ignoring ENGINE_RESULT for mismatched FEN');
        return;
      }
      if (normalizeEngineMode(getSettings().engineMode) === 'neural') {
        return;
      }

      clearTimeout(analysisWatchdog); // valid result received
      handleEngineAnalysisPayload(data, getSettings(), false);
    }

    if (message.type === 'ENGINE_PROGRESS' && window.__chessAssistantUI) {
      if (normalizeEngineMode(getSettings().engineMode) === 'neural') return;
      const ui = window.__chessAssistantUI;
      const progData = message.data;
      if (!progData) return;
      if (getSettings().puzzleMode && puzzleSession) return;
      if (gameScanActive && gameScanReqId != null && progData.requestId === gameScanReqId) return;

      if (progData.requestId != null && progData.requestId !== activeRequestId) return;
      const activeTargetFen = getActiveAnalysisFEN() || lastFEN;
      if (progData.fen && activeTargetFen && fenPositionKey(progData.fen) !== fenPositionKey(activeTargetFen)) return;
      if (activeTargetFen && !isViewingDetachedAnalysis() && !analysisDeepPending) {
        const sideToMove = activeTargetFen.split(' ')[1] === 'b' ? 'black' : 'white';
        if (myMovesOnly && sideToMove !== detectPlayerColor()) return;
      }

      if (activeTargetFen) armWatchdog(activeTargetFen);

      const settings = getSettings();
      const isHumanMode = !analysisDeepPending && (settings.engineMode || 'engine') === 'human' && !!humanApi();
      const quizLocked = !!settings.suggestionMode && !!settings.suggestionQuizMode && !currentQuizState.revealed;

      if (progData.score && !quizLocked) {
        ui.updateEval(progData.score);
      }
      if (progData.score || progData.pv) {
        const validProgMove = !isHumanMode && !quizLocked && progData.pv && progData.pv[0] && (!activeTargetFen || isMoveLegalForFEN(activeTargetFen, progData.pv[0]));
        const meta = formatScoreMeta(progData.score);
        const moveText = quizLocked
          ? 'Quiz: Pick Best'
          : (isHumanMode ? 'Thinking…' : (validProgMove ? formatMoveLabel(activeTargetFen, progData.pv[0]) : 'Calculating'));
        setBestMoveSummary(ui.shadowRoot, {
          evalText: quizLocked ? '?' : meta.text,
          moveText,
          depthText: progData.depth ? `D${progData.depth}` : `D${analysisDepth}`,
          tone: quizLocked ? 'neutral' : meta.tone,
        });
      }
      updateEngineCenterState('analyzing', isHumanMode ? `Human · D${progData.depth || '?'}` : `D${progData.depth || '?'}`);
      ui.setStatus(
        isHumanMode
          ? `Human thinking · D${progData.depth || '?'}…`
          : `Analyzing D${progData.depth || '?'}/${(lastAnalyzeRequest && lastAnalyzeRequest.depth) || analysisDepth}…`,
        'active'
      );
    }

    if (message.type === 'TOGGLE_UI' && window.__chessAssistantUI) {
      window.__chessAssistantUI.toggle();
    }

    return false;
  });

  // ===========================================================================
  // INITIALIZATION
  // ===========================================================================

  async function init() {
    const site = detectSite();
    if (!site) {
      console.log('[Chess Assistant] Not a supported chess site.');
      return;
    }

    console.log(`[Chess Assistant] Detected site: ${site}`);

    if (storageApi) {
      await storageApi.load();
    }

    // Inject the UI overlay
    injectUI();

    // Notify the background that a chess tab is active.
    // This triggers eager engine initialization and lets us receive ENGINE_READY.
    chrome.runtime.sendMessage({ type: 'CONTENT_SCRIPT_READY' }).catch(() => {});

    // Start observing the board for changes
    // Wait a beat for the board to fully render its pieces
    setTimeout(startObserver, 2000);
  }

  // Run initialization when the DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
