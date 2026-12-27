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
  const RECORD_SCHEMA_VERSION = 2;
  const FALLBACK_KEY = 'chessio_game_library_fallback_v1';
  const MAX_GAMES = 250;

  const ENGINE_SOURCES = Object.freeze({
    STOCKFISH: 'stockfish',
    NEURAL: 'chessio-neural',
    NEURAL_V1: 'chessio-neural-v1',
    NEURAL_V2C: 'chessio-neural-v2c',
    HUMAN: 'human',
    UNKNOWN: 'unknown',
  });

  const ENGINE_LABELS = Object.freeze({
    stockfish: 'Stockfish',
    'chessio-neural': 'Chessio Neural',
    'chessio-neural-v1': 'Chessio Neural V1',
    'chessio-neural-v2c': 'Chessio Neural V2-C',
    human: 'Human Mode',
    unknown: 'Unknown (Legacy)',
  });

  function isNeuralSource(src) {
    return src === ENGINE_SOURCES.NEURAL || src === ENGINE_SOURCES.NEURAL_V1 || src === ENGINE_SOURCES.NEURAL_V2C;
  }

  const NEURAL_BUCKET_KEYS = [ENGINE_SOURCES.NEURAL_V2C, ENGINE_SOURCES.NEURAL_V1, ENGINE_SOURCES.NEURAL];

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

  function compactEvalSnapshots(rawSnapshots, sourceHint = null) {
    if (!rawSnapshots || typeof rawSnapshots !== 'object') return {};
    const out = {};
    const entries = Object.entries(rawSnapshots).slice(0, 260);
    for (const [fenKey, val] of entries) {
      if (!val || typeof val !== 'object') continue;
      if (!sourceHint || !isNeuralSource(sourceHint)) {
        if (isNeuralSource(val.engineSource) || isNeuralSource(val.source)) {
          continue; // Never let Neural snapshots leak into Stockfish / legacy evalSnapshots
        }
      }
      if (!Array.isArray(val.lines) || val.lines.length === 0) continue;
      const core = normFenCore(fenKey);
      const inferredSource = val.engineSource === ENGINE_SOURCES.STOCKFISH || sourceHint === ENGINE_SOURCES.STOCKFISH
        ? ENGINE_SOURCES.STOCKFISH
        : ENGINE_SOURCES.UNKNOWN;
      out[core] = {
        fen: val.fen || fenKey,
        positionKey: core,
        engineSource: inferredSource,
        engineLabel: ENGINE_LABELS[inferredSource],
        scorePerspective: 'white',
        evaluationWhiteCp: typeof val.evaluationWhiteCp === 'number' ? Math.round(val.evaluationWhiteCp) : null,
        depth: val.depth ?? val.lines[0]?.depth ?? null,
        bestMove: val.bestMove || val.lines[0]?.pv?.[0] || '(none)',
        lines: val.lines.slice(0, 3).map((ln) => ({
          rank: ln.rank || 1,
          depth: ln.depth ?? 0,
          score: ln.score || null,
          pv: Array.isArray(ln.pv) ? ln.pv.slice(0, 6) : [],
        })),
        timestamp: typeof val.timestamp === 'number' ? val.timestamp : Date.now(),
      };
    }
    return out;
  }

  function compactNeuralSnapshots(rawSnapshots, fallbackModel = {}, bucketSource = ENGINE_SOURCES.NEURAL) {
    if (!rawSnapshots || typeof rawSnapshots !== 'object') return {};
    const out = {};
    const entries = Object.entries(rawSnapshots).slice(0, 260);
    for (const [rawKey, val] of entries) {
      if (!val || typeof val !== 'object') continue;
      if (val.engineSource && !isNeuralSource(val.engineSource) && !isNeuralSource(val.source)) {
        continue; // Reject Stockfish / unknown data inside Neural container
      }
      const fen = val.fen || rawKey;
      const posKey = val.positionKey || normFenCore(fen);
      const modelHash = val.modelHash || fallbackModel.modelHash || null;
      const modelVersion = val.modelVersion || fallbackModel.modelVersion || 'CHNN-v1';
      if (!modelHash) continue;
      const snapSrc = isNeuralSource(val.engineSource)
        ? val.engineSource
        : (isNeuralSource(bucketSource) ? bucketSource : ENGINE_SOURCES.NEURAL);
      const searchDepth = Number.isFinite(Number(val.searchDepth)) ? Number(val.searchDepth) : 1;
      const quiescenceDepth = Number.isFinite(Number(val.quiescenceDepth)) ? Number(val.quiescenceDepth) : 2;
      const snapKey = `${posKey}::${String(modelHash).toLowerCase()}::d${searchDepth}q${quiescenceDepth}`;

      out[snapKey] = {
        fen,
        positionKey: posKey,
        moveNumber: typeof val.moveNumber === 'number' ? val.moveNumber : (typeof val.ply === 'number' ? Math.ceil(val.ply / 2) : null),
        moveIndex: typeof val.moveIndex === 'number' ? val.moveIndex : (typeof val.ply === 'number' ? val.ply : null),
        engineSource: snapSrc,
        engineLabel: ENGINE_LABELS[snapSrc] || ENGINE_LABELS[ENGINE_SOURCES.NEURAL],
        modelVersion,
        modelHash: String(modelHash).toLowerCase(),
        scorePerspective: 'white',
        evaluationWhiteCp: typeof val.evaluationWhiteCp === 'number'
          ? Math.round(val.evaluationWhiteCp)
          : (typeof val.evaluationCp === 'number' ? Math.round(val.evaluationCp) : null),
        evaluationStmCp: typeof val.evaluationStmCp === 'number' ? Math.round(val.evaluationStmCp) : null,
        whiteScore: val.whiteScore || val.lines?.[0]?.score || null,
        wdl: val.wdl || val.wdlStm || null,
        wdlWhite: val.wdlWhite || null,
        searchDepth,
        quiescenceDepth,
        bestMove: val.bestMove || val.rankedMoves?.[0]?.uci || null,
        rankedMoves: Array.isArray(val.rankedMoves) ? val.rankedMoves.slice(0, 5).map((m) => ({
          uci: m.uci || null,
          san: m.san || null,
          evalWhiteCp: m.evalWhiteCp ?? null,
          evalStmCp: m.evalStmCp ?? null,
          wdlStm: m.wdlStm || null,
          wdlWhite: m.wdlWhite || null,
          pv: Array.isArray(m.pv) ? m.pv.slice(0, 6) : [],
        })) : [],
        lines: Array.isArray(val.lines) ? val.lines.slice(0, 3).map((ln) => ({
          rank: ln.rank || 1,
          depth: ln.depth ?? searchDepth,
          quiescenceDepth: ln.quiescenceDepth ?? quiescenceDepth,
          score: ln.score || null,
          pv: Array.isArray(ln.pv) ? ln.pv.slice(0, 6) : [],
          source: snapSrc,
          engineSource: snapSrc,
        })) : [],
        timestamp: typeof val.timestamp === 'number' ? val.timestamp : Date.now(),
      };
    }
    return out;
  }

  function buildAnalysisBySource(input = {}) {
    const map = {};
    const incoming = (input.analysisBySource && typeof input.analysisBySource === 'object') ? input.analysisBySource : {};

    if (incoming[ENGINE_SOURCES.STOCKFISH]) {
      const sf = incoming[ENGINE_SOURCES.STOCKFISH];
      const snaps = compactEvalSnapshots(sf.snapshots, ENGINE_SOURCES.STOCKFISH);
      map[ENGINE_SOURCES.STOCKFISH] = {
        engineSource: ENGINE_SOURCES.STOCKFISH,
        engineLabel: ENGINE_LABELS[ENGINE_SOURCES.STOCKFISH],
        evaluatedPlies: typeof sf.evaluatedPlies === 'number' ? sf.evaluatedPlies : Object.keys(snaps).length,
        whiteAccuracy: sf.whiteAccuracy ?? null,
        blackAccuracy: sf.blackAccuracy ?? null,
        whiteACPL: sf.whiteACPL ?? null,
        blackACPL: sf.blackACPL ?? null,
        snapshots: snaps,
        updatedAt: typeof sf.updatedAt === 'number' ? sf.updatedAt : Date.now(),
      };
    }

    for (const nKey of NEURAL_BUCKET_KEYS) {
      if (!incoming[nKey]) continue;
      const n = incoming[nKey];
      const snaps = compactNeuralSnapshots(n.snapshots, { modelVersion: n.modelVersion, modelHash: n.modelHash }, nKey);
      const firstSnap = Object.values(snaps)[0] || null;
      map[nKey] = {
        engineSource: nKey,
        engineLabel: ENGINE_LABELS[nKey] || ENGINE_LABELS[ENGINE_SOURCES.NEURAL],
        modelVersion: n.modelVersion || firstSnap?.modelVersion || null,
        modelHash: n.modelHash || firstSnap?.modelHash || null,
        evaluatedPlies: typeof n.evaluatedPlies === 'number' ? n.evaluatedPlies : Object.keys(snaps).length,
        neuralWhiteAvgLossCp: n.neuralWhiteAvgLossCp ?? null,
        neuralBlackAvgLossCp: n.neuralBlackAvgLossCp ?? null,
        snapshots: snaps,
        updatedAt: typeof n.updatedAt === 'number' ? n.updatedAt : Date.now(),
      };
    }

    if (incoming[ENGINE_SOURCES.UNKNOWN]) {
      const uk = incoming[ENGINE_SOURCES.UNKNOWN];
      const snaps = compactEvalSnapshots(uk.snapshots, ENGINE_SOURCES.UNKNOWN);
      if (Object.keys(snaps).length > 0) {
        map[ENGINE_SOURCES.UNKNOWN] = {
          engineSource: ENGINE_SOURCES.UNKNOWN,
          engineLabel: ENGINE_LABELS[ENGINE_SOURCES.UNKNOWN],
          legacy: true,
          evaluatedPlies: typeof uk.evaluatedPlies === 'number' ? uk.evaluatedPlies : Object.keys(snaps).length,
          snapshots: snaps,
          updatedAt: typeof uk.updatedAt === 'number' ? uk.updatedAt : Date.now(),
        };
      }
    }

    // Also incorporate explicit top-level snapshots when saving from content.js
    if (input.engineSource === ENGINE_SOURCES.STOCKFISH && input.evalSnapshots) {
      const sfSnaps = compactEvalSnapshots(input.evalSnapshots, ENGINE_SOURCES.STOCKFISH);
      map[ENGINE_SOURCES.STOCKFISH] = {
        engineSource: ENGINE_SOURCES.STOCKFISH,
        engineLabel: ENGINE_LABELS[ENGINE_SOURCES.STOCKFISH],
        evaluatedPlies: typeof input.evaluatedPlies === 'number' ? input.evaluatedPlies : Object.keys(sfSnaps).length,
        whiteAccuracy: input.whiteAccuracy ?? null,
        blackAccuracy: input.blackAccuracy ?? null,
        whiteACPL: input.whiteACPL ?? null,
        blackACPL: input.blackACPL ?? null,
        snapshots: { ...(map[ENGINE_SOURCES.STOCKFISH]?.snapshots || {}), ...sfSnaps },
        updatedAt: Date.now(),
      };
    } else if (isNeuralSource(input.engineSource) && input.neuralSnapshots) {
      const nKey = input.engineSource;
      const nSnaps = compactNeuralSnapshots(input.neuralSnapshots, { modelVersion: input.modelVersion, modelHash: input.modelHash }, nKey);
      const firstSnap = Object.values(nSnaps)[0] || null;
      map[nKey] = {
        engineSource: nKey,
        engineLabel: ENGINE_LABELS[nKey] || ENGINE_LABELS[ENGINE_SOURCES.NEURAL],
        modelVersion: input.modelVersion || firstSnap?.modelVersion || null,
        modelHash: input.modelHash || firstSnap?.modelHash || null,
        evaluatedPlies: typeof input.neuralEvaluatedPlies === 'number' ? input.neuralEvaluatedPlies : Object.keys(nSnaps).length,
        neuralWhiteAvgLossCp: input.neuralWhiteAvgLossCp ?? null,
        neuralBlackAvgLossCp: input.neuralBlackAvgLossCp ?? null,
        snapshots: { ...(map[nKey]?.snapshots || {}), ...nSnaps },
        updatedAt: Date.now(),
      };
    }

    return map;
  }

  /**
   * Idempotently normalize/migrate a legacy v1 record without discarding data
   * or falsely inferring Neural or Stockfish when origin provenance is missing.
   */
  function migrateLegacyRecord(raw) {
    if (!raw || typeof raw !== 'object') return raw;
    if (raw.recordSchemaVersion >= RECORD_SCHEMA_VERSION && raw.analysisBySource) {
      return raw;
    }

    const legacySnapshots = compactEvalSnapshots(raw.evalSnapshots, ENGINE_SOURCES.UNKNOWN);
    const hasLegacySnaps = Object.keys(legacySnapshots).length > 0;
    const bySource = buildAnalysisBySource(raw);

    if (hasLegacySnaps && !bySource[ENGINE_SOURCES.STOCKFISH] && !bySource[ENGINE_SOURCES.UNKNOWN]) {
      bySource[ENGINE_SOURCES.UNKNOWN] = {
        engineSource: ENGINE_SOURCES.UNKNOWN,
        engineLabel: ENGINE_LABELS[ENGINE_SOURCES.UNKNOWN],
        legacy: true,
        evaluatedPlies: typeof raw.evaluatedPlies === 'number' ? raw.evaluatedPlies : Object.keys(legacySnapshots).length,
        whiteAccuracy: raw.whiteAccuracy ?? null,
        blackAccuracy: raw.blackAccuracy ?? null,
        snapshots: legacySnapshots,
        updatedAt: raw.updatedAt || raw.savedAt || Date.now(),
      };
    }

    const firstNeuralKey = NEURAL_BUCKET_KEYS.find((k) => Boolean(bySource[k])) || null;
    const engineSources = Object.keys(bySource);
    const primaryEngineSource = raw.primaryEngineSource
      || (bySource[ENGINE_SOURCES.STOCKFISH] ? ENGINE_SOURCES.STOCKFISH
        : (firstNeuralKey || ENGINE_SOURCES.UNKNOWN));

    return {
      ...raw,
      recordSchemaVersion: RECORD_SCHEMA_VERSION,
      legacySource: true,
      engineSources: engineSources.length > 0 ? engineSources : [ENGINE_SOURCES.UNKNOWN],
      primaryEngineSource,
      analysisBySource: bySource,
    };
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

    const bySource = buildAnalysisBySource(input);
    const sfBucket = bySource[ENGINE_SOURCES.STOCKFISH] || null;
    const activeNeuralKey = (isNeuralSource(input.engineSource) && bySource[input.engineSource])
      ? input.engineSource
      : (NEURAL_BUCKET_KEYS.find((k) => Boolean(bySource[k])) || null);
    const neuralBucket = activeNeuralKey ? bySource[activeNeuralKey] : null;
    const engineSources = Object.keys(bySource);
    const primaryEngineSource = isNeuralSource(input.engineSource)
      ? input.engineSource
      : (input.engineSource === ENGINE_SOURCES.STOCKFISH
          ? ENGINE_SOURCES.STOCKFISH
          : (sfBucket ? ENGINE_SOURCES.STOCKFISH : (activeNeuralKey || ENGINE_SOURCES.UNKNOWN)));

    // Keep legacy top-level evalSnapshots strictly Stockfish-only (never Neural!)
    const legacySafeEvalSnapshots = isNeuralSource(input.engineSource)
      ? (sfBucket ? compactEvalSnapshots(sfBucket.snapshots, ENGINE_SOURCES.STOCKFISH) : {})
      : compactEvalSnapshots(input.evalSnapshots, input.engineSource || null);

    return {
      id: input.id || `g_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      recordSchemaVersion: RECORD_SCHEMA_VERSION,
      legacySource: false,
      fingerprint,
      title: input.title || `${white} vs ${black}`,
      site: input.site || headers.Site || 'Chessio',
      event: input.event || headers.Event || 'Chessio Game',
      source: input.source || 'live',
      engineSources,
      primaryEngineSource,
      modelVersion: neuralBucket?.modelVersion || (isNeuralSource(input.engineSource) ? (input.modelVersion || null) : null),
      modelHash: neuralBucket?.modelHash || (isNeuralSource(input.engineSource) ? (input.modelHash || null) : null),
      white,
      black,
      whiteElo: input.whiteElo || headers.WhiteElo || null,
      blackElo: input.blackElo || headers.BlackElo || null,
      date,
      result,
      opening: openingName,
      totalPlies: typeof input.totalPlies === 'number' ? input.totalPlies : moves.length,
      evaluatedPlies: sfBucket ? sfBucket.evaluatedPlies : 0,
      neuralEvaluatedPlies: neuralBucket ? neuralBucket.evaluatedPlies : 0,
      whiteAccuracy: sfBucket ? sfBucket.whiteAccuracy : null,
      blackAccuracy: sfBucket ? sfBucket.blackAccuracy : null,
      neuralWhiteAvgLossCp: neuralBucket ? neuralBucket.neuralWhiteAvgLossCp : null,
      neuralBlackAvgLossCp: neuralBucket ? neuralBucket.neuralBlackAvgLossCp : null,
      startFen,
      pgn,
      headers: { ...headers, White: white, Black: black, Date: date, Result: result },
      evalSnapshots: legacySafeEvalSnapshots,
      analysisBySource: bySource,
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
    const existingRaw = all.find((g) => g.fingerprint === rec.fingerprint);
    if (existingRaw) {
      const existing = migrateLegacyRecord(existingRaw);
      const existingBySource = existing.analysisBySource || {};
      const incomingBySource = rec.analysisBySource || {};

      const mergedBySource = { ...existingBySource };
      let addedOrRicherSource = false;

      if (incomingBySource[ENGINE_SOURCES.STOCKFISH]) {
        const incSf = incomingBySource[ENGINE_SOURCES.STOCKFISH];
        const prevSf = existingBySource[ENGINE_SOURCES.STOCKFISH] || null;
        const nextSnaps = { ...(prevSf?.snapshots || {}), ...incSf.snapshots };
        if (!prevSf || Object.keys(nextSnaps).length > Object.keys(prevSf.snapshots || {}).length || incSf.evaluatedPlies > (prevSf.evaluatedPlies || 0)) {
          addedOrRicherSource = true;
        }
        mergedBySource[ENGINE_SOURCES.STOCKFISH] = {
          ...(prevSf || {}),
          ...incSf,
          snapshots: nextSnaps,
          evaluatedPlies: Math.max(prevSf?.evaluatedPlies || 0, incSf.evaluatedPlies || 0, Object.keys(nextSnaps).length),
          whiteAccuracy: incSf.whiteAccuracy ?? prevSf?.whiteAccuracy ?? null,
          blackAccuracy: incSf.blackAccuracy ?? prevSf?.blackAccuracy ?? null,
        };
      }

      for (const nKey of NEURAL_BUCKET_KEYS) {
        if (!incomingBySource[nKey]) continue;
        const incN = incomingBySource[nKey];
        const prevN = existingBySource[nKey] || null;
        const nextSnaps = { ...(prevN?.snapshots || {}), ...incN.snapshots };
        if (!prevN || Object.keys(nextSnaps).length > Object.keys(prevN.snapshots || {}).length || incN.evaluatedPlies > (prevN.evaluatedPlies || 0)) {
          addedOrRicherSource = true;
        }
        mergedBySource[nKey] = {
          ...(prevN || {}),
          ...incN,
          modelVersion: incN.modelVersion || prevN?.modelVersion || null,
          modelHash: incN.modelHash || prevN?.modelHash || null,
          snapshots: nextSnaps,
          evaluatedPlies: Math.max(prevN?.evaluatedPlies || 0, incN.evaluatedPlies || 0, Object.keys(nextSnaps).length),
          neuralWhiteAvgLossCp: incN.neuralWhiteAvgLossCp ?? prevN?.neuralWhiteAvgLossCp ?? null,
          neuralBlackAvgLossCp: incN.neuralBlackAvgLossCp ?? prevN?.neuralBlackAvgLossCp ?? null,
        };
      }

      const updatedRes = rec.result && rec.result !== '*' && existing.result === '*';
      const shouldUpdate = opts.updateIfRicher !== false && (addedOrRicherSource || updatedRes || opts.forceUpdate);
      if (!shouldUpdate) {
        return { ok: true, duplicate: true, updated: false, game: existing };
      }

      const sfBucket = mergedBySource[ENGINE_SOURCES.STOCKFISH] || null;
      const mergedNeuralKey = NEURAL_BUCKET_KEYS.find((k) => Boolean(mergedBySource[k])) || null;
      const neuralBucket = mergedNeuralKey ? mergedBySource[mergedNeuralKey] : null;
      const mergedSources = Object.keys(mergedBySource);
      const merged = {
        ...existing,
        ...rec,
        id: existing.id,
        recordSchemaVersion: RECORD_SCHEMA_VERSION,
        legacySource: Boolean(existing.legacySource && !sfBucket && !neuralBucket),
        savedAt: existing.savedAt,
        updatedAt: Date.now(),
        analysisBySource: mergedBySource,
        engineSources: mergedSources,
        primaryEngineSource: rec.primaryEngineSource !== ENGINE_SOURCES.UNKNOWN ? rec.primaryEngineSource : existing.primaryEngineSource,
        modelVersion: neuralBucket?.modelVersion || existing.modelVersion || null,
        modelHash: neuralBucket?.modelHash || existing.modelHash || null,
        evalSnapshots: { ...(existing.evalSnapshots || {}), ...(rec.evalSnapshots || {}) },
        evaluatedPlies: sfBucket ? sfBucket.evaluatedPlies : (existing.evaluatedPlies || 0),
        neuralEvaluatedPlies: neuralBucket ? neuralBucket.evaluatedPlies : (existing.neuralEvaluatedPlies || 0),
        whiteAccuracy: sfBucket ? sfBucket.whiteAccuracy : existing.whiteAccuracy,
        blackAccuracy: sfBucket ? sfBucket.blackAccuracy : existing.blackAccuracy,
        neuralWhiteAvgLossCp: neuralBucket ? neuralBucket.neuralWhiteAvgLossCp : (existing.neuralWhiteAvgLossCp ?? null),
        neuralBlackAvgLossCp: neuralBucket ? neuralBucket.neuralBlackAvgLossCp : (existing.neuralBlackAvgLossCp ?? null),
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

  function getSnapshotsForSource(record, engineSource) {
    const rec = migrateLegacyRecord(record);
    if (!rec || !rec.analysisBySource) return {};
    const bucket = rec.analysisBySource[engineSource];
    return bucket && bucket.snapshots ? bucket.snapshots : {};
  }

  async function listGames(options = {}) {
    const all = (await readAllRaw()).map(migrateLegacyRecord);
    const q = String(options.search || '').trim().toLowerCase();
    const filterResult = options.filterResult && options.filterResult !== 'all' ? options.filterResult : null;
    const sortBy = options.sortBy || 'newest';

    let filtered = all;
    if (q) {
      filtered = filtered.filter((g) => {
        const hay = `${g.white || ''} ${g.black || ''} ${g.date || ''} ${g.opening || ''} ${g.event || ''} ${g.site || ''} ${g.result || ''} ${(g.engineSources || []).join(' ')} ${g.modelVersion || ''}`.toLowerCase();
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
    const found = all.find((g) => g.id === id) || null;
    return found ? migrateLegacyRecord(found) : null;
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
    RECORD_SCHEMA_VERSION,
    MAX_GAMES,
    ENGINE_SOURCES,
    ENGINE_LABELS,
    isNeuralSource,
    computeGameFingerprint,
    migrateLegacyRecord,
    getSnapshotsForSource,
    saveGame,
    listGames,
    getGame,
    deleteGame,
    clearAll,
    countGames,
  };
})(typeof window !== 'undefined' ? window : globalThis);
