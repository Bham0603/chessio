// =============================================================================
// src/core/game-library.js — Chessio 2.0 Local Game History & Library
// =============================================================================
// Exposed on window.__chessio.library.
// Uses IndexedDB (db: 'chessio_games_db', store: 'games') for scalable offline
// storage without bloating chrome.storage.sync/local. Falls back seamlessly to
// bounded local/memory storage if IndexedDB is unavailable in sandboxed hosts.
// Supports:
//   - Duplicate prevention via deterministic startFEN + UCI move fingerprinting
//   - Save, list, search (player/date/opening/event), sort (newest/oldest/result)
//   - Get, delete, clear, and compact evaluation snapshot preservation
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  const DB_NAME = 'chessio_games_db';
  const DB_VERSION = 1;
  const STORE_NAME = 'games';
  const FALLBACK_KEY = 'chessio_game_library_fallback_v1';
  const MAX_GAMES = 250;

  let memGames = [];
  let cachedDb = null;

  function todayDateDot() {
    const d = new Date();
    return `${d.getUTCFullYear()}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${String(d.getUTCDate()).padStart(2, '0')}`;
  }

  function normFenCore(fen) {
    const parts = String(fen || '').trim().split(/\s+/);
    return `${parts[0] || ''}|${parts[1] || 'w'}|${parts[2] || '-'}|${parts[3] || '-'}`;
  }

  function hashString(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function computeGameFingerprint(record = {}) {
    const startCore = normFenCore(record.startFen || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
    const uciSeq = Array.isArray(record.moves)
      ? record.moves.map((m) => m.uci || m.san || '').join(' ')
      : String(record.pgn || '');
    const pW = String(record.white || record.headers?.White || '').trim().toLowerCase();
    const pB = String(record.black || record.headers?.Black || '').trim().toLowerCase();
    const base = `${startCore}::${uciSeq}::${pW}::${pB}`;
    return `fp_${hashString(base)}_${(Array.isArray(record.moves) ? record.moves.length : 0)}`;
  }

  function compactEvalSnapshots(rawSnapshots) {
    if (!rawSnapshots || typeof rawSnapshots !== 'object') return {};
    const out = {};
    const entries = Object.entries(rawSnapshots).slice(0, 260);
    for (const [fenKey, val] of entries) {
      if (!val || !Array.isArray(val.lines) || val.lines.length === 0) continue;
      out[normFenCore(fenKey)] = {
        bestMove: val.bestMove || val.lines[0]?.pv?.[0] || '(none)',
        lines: val.lines.slice(0, 2).map((ln) => ({
          rank: ln.rank || 1,
          depth: ln.depth ?? 0,
          score: ln.score || null,
          pv: Array.isArray(ln.pv) ? ln.pv.slice(0, 6) : [],
        })),
      };
    }
    return out;
  }

  function normalizeRecord(input = {}) {
    const headers = (input.headers && typeof input.headers === 'object') ? { ...input.headers } : {};
    const moves = Array.isArray(input.moves) ? input.moves : [];
    const result = input.result || headers.Result || '*';
    const white = String(input.white || headers.White || 'White').trim() || 'White';
    const black = String(input.black || headers.Black || 'Black').trim() || 'Black';
    const date = String(input.date || headers.Date || todayDateDot()).trim();
    const startFen = input.startFen || (ns.chess ? ns.chess.START_FEN : 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
    const pgn = (typeof input.pgn === 'string' && input.pgn.trim())
      ? input.pgn.trim()
      : (ns.chess ? ns.chess.exportPGN({ headers: { ...headers, White: white, Black: black, Date: date, Result: result }, startFen, moves, result }) : '');

    const opening = input.opening || (ns.analysis ? ns.analysis.identifyOpening(moves, moves[moves.length - 1]?.fenAfter || startFen) : null);
    const openingName = typeof opening === 'string'
      ? opening
      : (opening && opening.name ? `${opening.eco ? `${opening.eco} ` : ''}${opening.name}` : '');

    const fingerprint = input.fingerprint || computeGameFingerprint({ startFen, moves, pgn, white, black, headers });
    const now = Date.now();
    return {
      id: input.id || `g_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      fingerprint,
      title: input.title || `${white} vs ${black}`,
      site: input.site || headers.Site || 'Chessio',
      event: input.event || headers.Event || 'Chessio Game',
      source: input.source || 'live',
      white,
      black,
      whiteElo: input.whiteElo || headers.WhiteElo || null,
      blackElo: input.blackElo || headers.BlackElo || null,
      date,
      result,
      opening: openingName,
      totalPlies: typeof input.totalPlies === 'number' ? input.totalPlies : moves.length,
      evaluatedPlies: typeof input.evaluatedPlies === 'number' ? input.evaluatedPlies : 0,
      whiteAccuracy: input.whiteAccuracy ?? null,
      blackAccuracy: input.blackAccuracy ?? null,
      startFen,
      pgn,
      headers: { ...headers, White: white, Black: black, Date: date, Result: result },
      evalSnapshots: compactEvalSnapshots(input.evalSnapshots),
      savedAt: typeof input.savedAt === 'number' ? input.savedAt : now,
      updatedAt: now,
    };
  }

  function hasIDB() {
    return typeof global.indexedDB !== 'undefined' && global.indexedDB && typeof global.indexedDB.open === 'function';
  }

  let idbUnavailable = false;

  function openDB() {
    if (idbUnavailable || !hasIDB()) return Promise.resolve(null);
    if (cachedDb) return Promise.resolve(cachedDb);
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => {
        idbUnavailable = true;
        done(null);
      }, 650);
      try {
        const req = global.indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
            store.createIndex('savedAt', 'savedAt', { unique: false });
            store.createIndex('fingerprint', 'fingerprint', { unique: false });
            store.createIndex('date', 'date', { unique: false });
            store.createIndex('result', 'result', { unique: false });
          }
        };
        req.onsuccess = () => {
          cachedDb = req.result;
          cachedDb.onclose = () => { cachedDb = null; };
          done(cachedDb);
        };
        req.onerror = () => done(null);
        req.onblocked = () => done(null);
      } catch (_) {
        done(null);
      }
    });
  }

  function readFallback() {
    if (memGames.length > 0) return memGames.slice();
    try {
      if (typeof global.localStorage !== 'undefined') {
        const raw = global.localStorage.getItem(FALLBACK_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) memGames = parsed;
        }
      }
    } catch (_) { /* ignore quota/sandbox errors */ }
    return memGames.slice();
  }

  function writeFallback(list) {
    memGames = list.slice(0, MAX_GAMES);
    try {
      if (typeof global.localStorage !== 'undefined') {
        global.localStorage.setItem(FALLBACK_KEY, JSON.stringify(memGames));
      }
    } catch (_) { /* ignore quota/sandbox errors */ }
  }

  async function readAllRaw() {
    const db = await openDB();
    if (!db) return readFallback();
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve(readFallback());
      } catch (_) {
        resolve(readFallback());
      }
    });
  }

  async function putRaw(record) {
    const db = await openDB();
    if (!db) {
      const list = readFallback().filter((g) => g.id !== record.id);
      list.unshift(record);
      writeFallback(list);
      return true;
    }
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(record);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch (_) {
        resolve(false);
      }
    });
  }

  async function deleteRaw(id) {
    const db = await openDB();
    if (!db) {
      writeFallback(readFallback().filter((g) => g.id !== id));
      return true;
    }
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(id);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch (_) {
        resolve(false);
      }
    });
  }

  async function saveGame(rawInput, opts = {}) {
    const rec = normalizeRecord(rawInput);
    if (!rec.pgn && rec.totalPlies === 0) {
      return { ok: false, error: 'Cannot save empty game without moves or PGN.' };
    }

    const all = await readAllRaw();
    const existing = all.find((g) => g.fingerprint === rec.fingerprint);
    if (existing) {
      const richerEval = rec.evaluatedPlies > (existing.evaluatedPlies || 0);
      const updatedRes = rec.result && rec.result !== '*' && existing.result === '*';
      const shouldUpdate = opts.updateIfRicher !== false && (richerEval || updatedRes || opts.forceUpdate);
      if (!shouldUpdate) {
        return { ok: true, duplicate: true, updated: false, game: existing };
      }
      const merged = {
        ...existing,
        ...rec,
        id: existing.id,
        savedAt: existing.savedAt,
        updatedAt: Date.now(),
        evalSnapshots: { ...(existing.evalSnapshots || {}), ...(rec.evalSnapshots || {}) },
        evaluatedPlies: Math.max(existing.evaluatedPlies || 0, rec.evaluatedPlies || 0),
        whiteAccuracy: rec.whiteAccuracy ?? existing.whiteAccuracy,
        blackAccuracy: rec.blackAccuracy ?? existing.blackAccuracy,
        result: (rec.result && rec.result !== '*') ? rec.result : existing.result,
      };
      await putRaw(merged);
      return { ok: true, duplicate: true, updated: true, game: merged };
    }

    // Prune oldest if at capacity
    if (all.length >= MAX_GAMES) {
      const sortedOld = all.slice().sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0));
      const removeCount = all.length - MAX_GAMES + 1;
      for (let i = 0; i < removeCount; i++) {
        if (sortedOld[i]) await deleteRaw(sortedOld[i].id);
      }
    }

    await putRaw(rec);
    return { ok: true, duplicate: false, updated: false, game: rec };
  }

  function sortRankResult(res) {
    if (res === '1-0') return 1;
    if (res === '1/2-1/2') return 2;
    if (res === '0-1') return 3;
    return 4;
  }

  async function listGames(options = {}) {
    const all = await readAllRaw();
    const q = String(options.search || '').trim().toLowerCase();
    const filterResult = options.filterResult && options.filterResult !== 'all' ? options.filterResult : null;
    const sortBy = options.sortBy || 'newest';

    let filtered = all;
    if (q) {
      filtered = filtered.filter((g) => {
        const hay = `${g.white || ''} ${g.black || ''} ${g.date || ''} ${g.opening || ''} ${g.event || ''} ${g.site || ''} ${g.result || ''}`.toLowerCase();
        return hay.includes(q);
      });
    }
    if (filterResult) {
      filtered = filtered.filter((g) => g.result === filterResult);
    }

    filtered = filtered.slice().sort((a, b) => {
      if (sortBy === 'oldest') {
        return (a.savedAt || 0) - (b.savedAt || 0);
      }
      if (sortBy === 'result') {
        const dr = sortRankResult(a.result) - sortRankResult(b.result);
        return dr !== 0 ? dr : (b.savedAt || 0) - (a.savedAt || 0);
      }
      return (b.savedAt || 0) - (a.savedAt || 0);
    });

    return filtered;
  }

  async function getGame(id) {
    if (!id) return null;
    const all = await readAllRaw();
    return all.find((g) => g.id === id) || null;
  }

  async function deleteGame(id) {
    if (!id) return false;
    return deleteRaw(id);
  }

  async function clearAll() {
    const db = await openDB();
    memGames = [];
    try {
      if (typeof global.localStorage !== 'undefined') global.localStorage.removeItem(FALLBACK_KEY);
    } catch (_) {}
    if (!db) return true;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch (_) {
        resolve(false);
      }
    });
  }

  async function countGames() {
    const all = await readAllRaw();
    return all.length;
  }

  ns.library = {
    DB_NAME,
    STORE_NAME,
    MAX_GAMES,
    computeGameFingerprint,
    saveGame,
    listGames,
    getGame,
    deleteGame,
    clearAll,
    countGames,
  };
})(typeof window !== 'undefined' ? window : globalThis);
