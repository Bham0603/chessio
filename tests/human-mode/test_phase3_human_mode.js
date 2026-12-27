// =============================================================================
// tests/human-mode/test_phase3_human_mode.js — M4.1 Phase 3 Integration Suite
// =============================================================================
// Validates the complete Phase 3 Continuous Elo Human Mode production integration:
//   1. Storage migration (`humanSkill`/`humanCustomRating` -> `humanElo`),
//      idempotence, bounds clamping, corrupt-payload recovery, and reload persistence
//   2. Manifest & background script load ordering + ANALYZE_FEN completeFirst forwarding
//   3. Continuous Elo behavior (400..2400, intermediate integers 1473/2137, monotonic
//      EV improvement, sparse-boundary banners, calibrated weights active)
//   4. Orthogonal 6 Playing Styles (distinct tactical/positional/risky preferences,
//      2000 Elo strength parity without blunder collapse, zero Elo-Style coupling)
//   5. Candidate generation, Offscreen complete-iteration-first MultiPV-5 + single
//      bounded rescue, Stockfish-unavailable JS-1ply fallback, corrupted-runtime safe
//      legal fallback diagnostics, 100% move legality across edge FENs, zero target leakage
//   6. Full Shadow DOM UI (`content.js`): removal of old skill-tier buttons, slider/input/tick
//      sync, invalid clamping, Engine<->Human<->Neural switching, cache completeness guard
// =============================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..');

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const SICILIAN_BLACK_FEN = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 2 3';
const KIWIPETE_FEN = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1';
const IN_CHECK_FEN = 'rnbqkbnr/ppppp1pp/8/5p1Q/4P3/8/PPPP1PPP/RNB1KBNR b KQkq - 1 2';
const PROMOTION_FEN = '3q1k2/4P3/8/8/8/8/8/4K3 w - - 0 1';
const EN_PASSANT_FEN = 'rnbqkbnr/ppp1pppp/8/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3';
const CASTLE_CHOICE_FEN = 'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4';
const MATE_FEN = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
const STALEMATE_FEN = '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeChromeStorageMock(initial = {}) {
  const mem = JSON.parse(JSON.stringify(initial));
  const listeners = new Set();
  return {
    mem,
    chromeStorage: {
      local: {
        get: (keys, cb) => {
          const keyList = Array.isArray(keys) ? keys : (keys ? [keys] : Object.keys(mem));
          const res = {};
          for (const k of keyList) {
            if (Object.prototype.hasOwnProperty.call(mem, k)) {
              res[k] = JSON.parse(JSON.stringify(mem[k]));
            }
          }
          if (typeof cb === 'function') { cb(res); return undefined; }
          return Promise.resolve(res);
        },
        set: (obj, cb) => {
          const prev = JSON.parse(JSON.stringify(mem));
          Object.assign(mem, JSON.parse(JSON.stringify(obj)));
          for (const fn of listeners) {
            try {
              const changes = {};
              for (const k of Object.keys(obj)) {
                changes[k] = { oldValue: prev[k], newValue: mem[k] };
              }
              fn(changes, 'local');
            } catch (_) {}
          }
          if (typeof cb === 'function') { cb(); return undefined; }
          return Promise.resolve();
        },
      },
      onChanged: {
        addListener: (fn) => listeners.add(fn),
        removeListener: (fn) => listeners.delete(fn),
      },
    },
  };
}

function loadHumanEngineStack(opts = {}) {
  const ctxObj = {
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Map,
    Set,
    Error,
    RegExp,
    Promise,
  };
  ctxObj.window = ctxObj;
  ctxObj.self = ctxObj;
  ctxObj.globalThis = ctxObj;
  const ctx = vm.createContext(ctxObj);

  const files = [
    'src/core/namespace.js',
    'src/core/chess-rules.js',
    'src/engine/threat-detection.js',
    'src/engine/human/chess-eval-fast.js',
    'src/engine/human/candidate-generator.js',
  ];
  if (!opts.omitParams) files.push('src/engine/human/human-elo-params.js');
  if (!opts.omitContinuousElo) files.push('src/engine/human/continuous-elo.js');
  if (!opts.omitStyles) files.push('src/engine/human/style-modifiers.js');
  if (!opts.omitHumanV2) files.push('src/engine/human/human-mode-v2.js');
  files.push('src/engine/human-mode.js');

  for (const rel of files) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    vm.runInContext(code, ctx, { filename: rel });
  }
  return ctx;
}

// Evaluate top-5 synthetic Stockfish lines for a position via fast 1-ply + tactical eval
function buildRealisticTop5Lines(ctx, fen) {
  const evalFast = ctx.__chessioExp.evalFast;
  const ev = evalFast.evaluatePositionAndLegalMoves(fen);
  const ranked = ev.moves.slice().sort((a, b) => (b.jsRawCP || 0) - (a.jsRawCP || 0));
  const turnSign = ev.turn === 'b' ? -1 : 1;
  return ranked.slice(0, 5).map((r, idx) => ({
    rank: idx + 1,
    depth: 14,
    score: r.deliversMate
      ? { type: 'mate', value: turnSign }
      : { type: 'cp', value: Math.round((r.jsRawCP || 0) * turnSign) },
    pv: [r.uci],
  }));
}

// -----------------------------------------------------------------------------
// SECTION 1: Storage Migration (`humanElo` 400..2400) & Persistence
// -----------------------------------------------------------------------------
async function testStorageMigration() {
  async function runCase(seedObj) {
    const { mem, chromeStorage } = makeChromeStorageMock(seedObj);
    const localStorageMap = new Map();
    const ctxObj = {
      console, setTimeout, clearTimeout, Promise, Object, Array, Set, String, Number, Boolean, Math, JSON,
      localStorage: {
        getItem: (k) => (localStorageMap.has(k) ? localStorageMap.get(k) : null),
        setItem: (k, v) => localStorageMap.set(k, String(v)),
      },
      chrome: { runtime: { lastError: null }, storage: chromeStorage },
    };
    ctxObj.window = ctxObj;
    ctxObj.globalThis = ctxObj;
    const ctx = vm.createContext(ctxObj);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/core/namespace.js'), 'utf8'), ctx, { filename: 'namespace.js' });
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/core/storage.js'), 'utf8'), ctx, { filename: 'storage.js' });
    const loaded = await ctx.__chessio.storage.load();
    return { loaded, st: ctx.__chessio.storage, mem };
  }

  // Fresh install defaults to 1200 + balanced, schemaVersion preserved as 2
  {
    const { loaded, st } = await runCase({});
    assert.strictEqual(loaded.schemaVersion, 2);
    assert.strictEqual(loaded.humanElo, 1200);
    assert.strictEqual(loaded.humanStyle, 'balanced');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(loaded, 'humanSkill'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(loaded, 'humanCustomRating'), false);
    assert.strictEqual(st.DEFAULT_HUMAN_ELO, 1200);
    assert.strictEqual(st.MIN_HUMAN_ELO, 400);
    assert.strictEqual(st.MAX_HUMAN_ELO, 2400);
  }

  // Legacy preset & custom mappings + preservation of unrelated settings
  const cases = [
    { raw: { schemaVersion: 2, humanSkill: 'beginner', theme: 'midnight', opacity: 82 }, expected: 600 },
    { raw: { schemaVersion: 2, humanSkill: 'intermediate' }, expected: 1000 },
    { raw: { schemaVersion: 2, humanSkill: 'advanced' }, expected: 1400 },
    { raw: { schemaVersion: 2, humanSkill: 'expert' }, expected: 1800 },
    { raw: { schemaVersion: 2, humanSkill: 'custom', humanCustomRating: 2000, humanStyle: 'aggressive', playerColor: 'black' }, expected: 2000 },
    { raw: { schemaVersion: 1, humanCustomRating: 1850 }, expected: 1850 },
    { raw: { schemaVersion: 2, humanSkill: 'custom', humanCustomRating: 9999 }, expected: 2400 },
    { raw: { schemaVersion: 2, humanSkill: 'custom', humanCustomRating: 120 }, expected: 400 },
    { raw: { schemaVersion: 2, humanElo: 1473, humanSkill: 'beginner', humanCustomRating: 600 }, expected: 1473 },
    { raw: { schemaVersion: 2, humanElo: 'bad_val' }, expected: 1200 },
    { raw: { schemaVersion: 2, humanElo: null }, expected: 1200 },
  ];

  for (const c of cases) {
    const { loaded, st, mem } = await runCase({ chessio_settings: c.raw });
    assert.strictEqual(loaded.humanElo, c.expected, `Failed migration for ${JSON.stringify(c.raw)}`);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(loaded, 'humanSkill'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(loaded, 'humanCustomRating'), false);
    // Persisted record in chrome.storage.local is clean and migrated
    assert.strictEqual(mem.chessio_settings.humanElo, c.expected);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(mem.chessio_settings, 'humanSkill'), false);
    // Idempotence check
    const twice = st.validateSettings(loaded);
    assert.deepStrictEqual(twice, loaded, 'validateSettings must be strictly idempotent');
  }

  // Unrelated fields preserved
  {
    const { loaded } = await runCase({
      chessio_settings: {
        schemaVersion: 2,
        humanSkill: 'custom',
        humanCustomRating: 2000,
        humanStyle: 'tactical',
        theme: 'midnight-slate',
        opacity: 0.77,
        playerColor: 'black',
        neuralModelVersion: 'v2c',
      },
    });
    assert.strictEqual(loaded.humanElo, 2000);
    assert.strictEqual(loaded.humanStyle, 'tactical');
    assert.strictEqual(loaded.theme, 'midnight-slate');
    assert.strictEqual(loaded.opacity, 0.77);
    assert.strictEqual(loaded.playerColor, 'black');
    assert.strictEqual(loaded.neuralModelVersion, 'v2c');
  }

  console.log('  [PASS] 1. Storage migration, legacy cleanup, clamping, idempotence & reload persistence');
}

// -----------------------------------------------------------------------------
// SECTION 2: Manifest & Background Order Sync + ANALYZE_FEN Forwarding + Leakage
// -----------------------------------------------------------------------------
function testManifestBackgroundAndCleanliness() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const csFiles = manifest.content_scripts[0].js;
  const requiredOrder = [
    'src/core/namespace.js',
    'src/core/chess-rules.js',
    'src/engine/threat-detection.js',
    'src/engine/human/chess-eval-fast.js',
    'src/engine/human/candidate-generator.js',
    'src/engine/human/human-elo-params.js',
    'src/engine/human/continuous-elo.js',
    'src/engine/human/style-modifiers.js',
    'src/engine/human/human-mode-v2.js',
    'src/engine/human-mode.js',
    'content.js',
  ];
  let prevIdx = -1;
  for (const f of requiredOrder) {
    const idx = csFiles.indexOf(f);
    assert.ok(idx > prevIdx, `Invalid script load position for ${f} (idx=${idx}, prev=${prevIdx})`);
    prevIdx = idx;
  }

  const bgSrc = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
  const match = bgSrc.match(/files:\s*\[([\s\S]*?)\]/);
  assert.ok(match, 'Could not find fallback files array in background.js');
  const bgFiles = Array.from(match[1].matchAll(/'([^']+)'/g), (m) => m[1]);
  assert.deepStrictEqual(bgFiles, csFiles, 'background.js fallback injection list must match manifest.json exactly');

  for (const key of ['completeFirst', 'expectedMultiPV', 'rescueDepth', 'rescueMovetimeMs']) {
    assert.ok(bgSrc.includes(key), `background.js must forward ${key} inside ANALYZE_FEN`);
  }

  // Zero target_uci / live prediction leakage on human_uci
  for (const rel of requiredOrder.filter((f) => f.includes('human'))) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!/target_uci/i.test(src), `${rel} must not contain target_uci`);
    const lines = src.split('\n');
    lines.forEach((ln, i) => {
      if (/human_uci/.test(ln)) {
        assert.ok(/Zero dependency on human_uci/i.test(ln), `${rel}:${i + 1} must not read human_uci`);
      }
    });
  }

  console.log('  [PASS] 2. Manifest/background sync, ANALYZE_FEN completeFirst forwarding & zero leakage');
}

// -----------------------------------------------------------------------------
// SECTION 3: Continuous Elo Curve, Intermediate Integers, Uncertainty & EV Monotonicity
// -----------------------------------------------------------------------------
function testContinuousEloAndCalibration() {
  const ctx = loadHumanEngineStack();
  const h = ctx.__chessio.human;

  // Normalization & arbitrary intermediate integers
  assert.strictEqual(h.normalizeElo(400), 400);
  assert.strictEqual(h.normalizeElo(2400), 2400);
  assert.strictEqual(h.normalizeElo(1473), 1473);
  assert.strictEqual(h.normalizeElo(2137), 2137);
  assert.strictEqual(h.normalizeElo(120), 400);
  assert.strictEqual(h.normalizeElo(3100), 2400);
  assert.strictEqual(h.normalizeElo('bad'), 1200);

  // Sparse boundary diagnostics without FIDE conflation
  const lowProf = h.describeEloProfile(450);
  const midProf = h.describeEloProfile(1200);
  const highProf = h.describeEloProfile(2350);
  assert.strictEqual(lowProf.regionConfidence, 'sparse_boundary_low');
  assert.strictEqual(midProf.regionConfidence, 'high');
  assert.strictEqual(highProf.regionConfidence, 'sparse_boundary_high');
  assert.match(highProf.uncertaintyNote, /not treat as 1:1 FIDE Elo/i);
  assert.strictEqual(midProf.calibrationSource, 'phase2-cont-elo-v1');

  // Construct synthetic tactical/blunder contrast positions with explicit Stockfish Top-5 CP
  const evalPositions = [
    {
      fen: KIWIPETE_FEN,
      lines: [
        { rank: 1, depth: 14, score: { type: 'cp', value: 180 }, pv: ['e2a6'] },
        { rank: 2, depth: 14, score: { type: 'cp', value: 155 }, pv: ['d5e6'] },
        { rank: 3, depth: 14, score: { type: 'cp', value: 110 }, pv: ['e1g1'] },
        { rank: 4, depth: 14, score: { type: 'cp', value: 45 }, pv: ['c3b5'] },
        { rank: 5, depth: 14, score: { type: 'cp', value: -210 }, pv: ['f3f6'] },
      ],
    },
    {
      fen: CASTLE_CHOICE_FEN,
      lines: [
        { rank: 1, depth: 14, score: { type: 'cp', value: 40 }, pv: ['c2c3'] },
        { rank: 2, depth: 14, score: { type: 'cp', value: 30 }, pv: ['e1g1'] },
        { rank: 3, depth: 14, score: { type: 'cp', value: 20 }, pv: ['d2d3'] },
        { rank: 4, depth: 14, score: { type: 'cp', value: -10 }, pv: ['b2b4'] },
        { rank: 5, depth: 14, score: { type: 'cp', value: -180 }, pv: ['f3e5'] },
      ],
    },
    {
      fen: SICILIAN_BLACK_FEN,
      lines: [
        { rank: 1, depth: 14, score: { type: 'cp', value: 30 }, pv: ['f8b4'] },
        { rank: 2, depth: 14, score: { type: 'cp', value: 25 }, pv: ['g8f6'] },
        { rank: 3, depth: 14, score: { type: 'cp', value: 10 }, pv: ['d7d6'] },
        { rank: 4, depth: 14, score: { type: 'cp', value: -45 }, pv: ['f8c5'] },
        { rank: 5, depth: 14, score: { type: 'cp', value: -250 }, pv: ['d8h4'] },
      ],
    },
  ];

  function meanEvCpLoss(elo, style = 'balanced') {
    let total = 0;
    for (const p of evalPositions) {
      const scored = h.scorePosition(p.fen, p.lines, { elo, style });
      assert.ok(scored && scored.calibratedModelActive, 'Calibrated model must be active');
      for (const c of scored.candidates) {
        total += c.probability * Math.max(0, c.estCpLoss || 0);
      }
    }
    return total / evalPositions.length;
  }

  const testElos = [400, 599, 600, 800, 1200, 1473, 1600, 2000, 2137, 2200, 2400];
  const evLosses = testElos.map((elo) => meanEvCpLoss(elo));
  for (let i = 1; i < testElos.length; i++) {
    assert.ok(
      evLosses[i] < evLosses[i - 1],
      `Expected strict monotonic EV CP loss improvement: Elo ${testElos[i - 1]} (${evLosses[i - 1].toFixed(2)}) vs ${testElos[i]} (${evLosses[i].toFixed(2)})`
    );
  }

  // Deterministic seed selection check across full Elo grid
  for (const elo of testElos) {
    const sel = h.selectHumanMove(KIWIPETE_FEN, evalPositions[0].lines, { elo, style: 'balanced', seed: 42 });
    assert.ok(sel && sel.meta, `Missing decision at Elo ${elo}`);
    assert.strictEqual(sel.meta.elo, elo);
    assert.strictEqual(sel.meta.calibratedModelActive, true);
    assert.strictEqual(sel.meta.fallbackActivated, false);
    assert.strictEqual(sel.meta.fallbackReason, null);
    assert.strictEqual(sel.meta.skillLabel, `Lichess ~${elo}`);
  }

  console.log(`  [PASS] 3. Continuous Elo monotonicity (400..2400 + intermediate 1473/2137): EV CP loss ${evLosses[0].toFixed(1)} -> ${evLosses[testElos.length - 1].toFixed(1)}`);
}

// -----------------------------------------------------------------------------
// SECTION 4: Six Playing Styles & 2000 Elo Parity Guarantee
// -----------------------------------------------------------------------------
function testStylesAndStrengthParity() {
  const ctx = loadHumanEngineStack();
  const h = ctx.__chessio.human;
  const styles = ['balanced', 'aggressive', 'defensive', 'positional', 'tactical', 'risky'];

  // Verify style distribution sensitivity on castling/attack choice position
  const lines = buildRealisticTop5Lines(ctx, CASTLE_CHOICE_FEN);
  const scoredByStyle = {};
  const closeLines = ['d2d3', 'b1c3', 'd1e2', 'e1g1', 'c4d5'].map((uci, i) =>
    ({ rank: i + 1, depth: 13, score: { type: 'cp', value: 30 - i }, pv: [uci] }));
  const pick = (style, candidateLines = closeLines) =>
    h.selectEngineStyleLine(CASTLE_CHOICE_FEN, candidateLines, style);
  assert.strictEqual(pick('balanced'), closeLines[0]);
  assert.strictEqual(pick('defensive').pv[0], 'e1g1');
  const mate = { ...closeLines[0], score: { type: 'mate', value: 3 } };
  const losingCastle = { ...closeLines[3], score: { type: 'cp', value: -20 } };
  for (const style of styles) {
    assert.strictEqual(pick(style, [mate, ...closeLines.slice(1)]), mate);
    assert.strictEqual(pick(style, [closeLines[0], losingCastle]), closeLines[0]);
  }
  const guardedCastle = style => h.scorePosition(CASTLE_CHOICE_FEN, closeLines,
    { elo: 2000, style, blunderGuard: true }).candidates.find(c => c.uci === 'e1g1').probability;
  assert.ok(guardedCastle('defensive') > guardedCastle('risky'));
  for (const st of styles) {
    const sc = h.scorePosition(CASTLE_CHOICE_FEN, lines, { elo: 2000, style: st });
    assert.ok(sc, `scorePosition failed for style=${st}`);
    const pMap = new Map(sc.candidates.map((c) => [c.uci, c.probability]));
    scoredByStyle[st] = { sc, pMap };
  }

  // Defensive must elevate castling (`e1g1`) more than Risky at equal 2000 Elo
  const pCastleDef = scoredByStyle.defensive.pMap.get('e1g1') || 0;
  const pCastleRisk = scoredByStyle.risky.pMap.get('e1g1') || 0;
  assert.ok(pCastleDef > pCastleRisk, `Defensive P(O-O)=${pCastleDef.toFixed(4)} should exceed Risky P(O-O)=${pCastleRisk.toFixed(4)}`);

  // Parity across all 6 styles at 2000 Elo vs 1200 Balanced
  const evalSuite = [
    {
      fen: KIWIPETE_FEN,
      lines: [
        { rank: 1, depth: 14, score: { type: 'cp', value: 180 }, pv: ['e2a6'] },
        { rank: 2, depth: 14, score: { type: 'cp', value: 155 }, pv: ['d5e6'] },
        { rank: 3, depth: 14, score: { type: 'cp', value: 120 }, pv: ['e1g1'] },
        { rank: 4, depth: 14, score: { type: 'cp', value: 45 }, pv: ['c3b5'] },
        { rank: 5, depth: 14, score: { type: 'cp', value: -240 }, pv: ['f3f6'] },
      ],
    },
    {
      fen: CASTLE_CHOICE_FEN,
      lines: [
        { rank: 1, depth: 14, score: { type: 'cp', value: 45 }, pv: ['e1g1'] },
        { rank: 2, depth: 14, score: { type: 'cp', value: 40 }, pv: ['c2c3'] },
        { rank: 3, depth: 14, score: { type: 'cp', value: 20 }, pv: ['d2d3'] },
        { rank: 4, depth: 14, score: { type: 'cp', value: -20 }, pv: ['b2b4'] },
        { rank: 5, depth: 14, score: { type: 'cp', value: -220 }, pv: ['f3e5'] },
      ],
    },
  ];

  function styleMeanLoss(elo, st) {
    let sum = 0;
    for (const p of evalSuite) {
      const sc = h.scorePosition(p.fen, p.lines, { elo, style: st });
      for (const c of sc.candidates) sum += c.probability * Math.max(0, c.estCpLoss || 0);
    }
    return sum / evalSuite.length;
  }

  const loss1200Bal = styleMeanLoss(1200, 'balanced');
  const loss1600Bal = styleMeanLoss(1600, 'balanced');
  const styleLosses2000 = styles.map((st) => ({ st, loss: styleMeanLoss(2000, st) }));
  for (const row of styleLosses2000) {
    assert.ok(
      row.loss < loss1600Bal && row.loss < loss1200Bal * 0.65,
      `2000 Elo (${row.st}) EV loss=${row.loss.toFixed(2)} drifted into weaker band (1600bal=${loss1600Bal.toFixed(2)}, 1200bal=${loss1200Bal.toFixed(2)})`
    );
  }
  const min2k = Math.min(...styleLosses2000.map((r) => r.loss));
  const max2k = Math.max(...styleLosses2000.map((r) => r.loss));
  assert.ok(max2k - min2k < 30, `2000 Elo style EV spread unexpectedly wide (${min2k.toFixed(2)}..${max2k.toFixed(2)})`);

  console.log(`  [PASS] 4. All 6 styles distinct & 2000 Elo strength parity maintained (EV loss ${min2k.toFixed(1)}..${max2k.toFixed(1)} vs 1200 Balanced ${loss1200Bal.toFixed(1)})`);
}

// -----------------------------------------------------------------------------
// SECTION 5: Offscreen Complete-First MultiPV-5, Rescue, Legality & Safe Fallback
// -----------------------------------------------------------------------------
async function testOffscreenCompleteFirstAndFallbacks() {
  // 5A. Offscreen MV3 Complete-Iteration-First & Rescue State Machine
  const EXT_ID = 'chessiom41p3offscreentestid000000';
  const OFFSCREEN_CODE = fs.readFileSync(path.join(ROOT, 'offscreen.js'), 'utf8');

  async function runOffscreenScenario(workerScriptFn) {
    const sentMsgs = [];
    const workers = [];
    const listeners = [];

    class SimWorker {
      constructor() {
        this.terminated = false;
        this.onmessage = null;
        this.searchIdx = 0;
        workers.push(this);
        setTimeout(() => {
          if (!this.terminated && this.onmessage) {
            this.onmessage({ data: 'uciok' });
            this.onmessage({ data: 'readyok' });
          }
        }, 5);
      }
      postMessage(cmd) {
        const s = String(cmd).trim();
        if (s === 'uci') return;
        if (s === 'isready') { setTimeout(() => !this.terminated && this.onmessage && this.onmessage({ data: 'readyok' }), 2); return; }
        if (s.startsWith('go ')) {
          this.searchIdx += 1;
          workerScriptFn(this, this.searchIdx, s);
        }
      }
      terminate() { this.terminated = true; }
    }

    const ctxObj = {
      Worker: SimWorker,
      document: { getElementById: () => null },
      URL, Set, Map, Promise, console: { log: () => {}, warn: () => {}, error: () => {} },
      setTimeout, clearTimeout, setInterval, clearInterval,
      chrome: {
        runtime: {
          id: EXT_ID,
          lastError: null,
          getURL: (p) => `chrome-extension://${EXT_ID}/${String(p).replace(/^\/+/, '')}`,
          onMessage: { addListener: (fn) => listeners.push(fn) },
          sendMessage: (msg, cb) => { sentMsgs.push(JSON.parse(JSON.stringify(msg))); if (cb) cb(); },
        },
      },
    };
    ctxObj.window = ctxObj;
    ctxObj.self = ctxObj;
    ctxObj.globalThis = ctxObj;
    const ctx = vm.createContext(ctxObj);
    vm.runInContext(OFFSCREEN_CODE, ctx, { filename: 'offscreen.js' });

    await sleep(30);
    const bgSender = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/background.js` };
    const dispatch = (msg) => listeners.forEach((fn) => fn(msg, bgSender, () => {}));

    return { dispatch, sentMsgs, cleanup: () => workers.forEach((w) => w.terminate()) };
  }

  // Case A: Partial D16 timeout after complete D14 -> returns complete D14 (never mixed!)
  {
    const sim = await runOffscreenScenario((w, idx) => {
      assert.strictEqual(idx, 1, 'Complete D14 should NOT trigger rescue');
      setTimeout(() => {
        const pvs = ['e2e4 e7e5', 'd2d4 d7d5', 'g1f3 b8c6', 'c2c4 e7e5', 'g2g3 d7d5'];
        for (let i = 0; i < 5; i++) {
          w.onmessage({ data: `info depth 14 multipv ${i + 1} score cp ${40 - i * 5} pv ${pvs[i]}` });
        }
        // Partial D16 (only 2 lines emitted before time cutoff)
        w.onmessage({ data: `info depth 16 multipv 1 score cp 42 pv d2d4 d7d5` });
        w.onmessage({ data: `info depth 16 multipv 2 score cp 35 pv e2e4 c7c5` });
        w.onmessage({ data: 'bestmove d2d4' });
      }, 15);
    });
    try {
      sim.dispatch({
        type: 'ANALYZE_FEN',
        tabId: 101,
        requestId: 7,
        fen: START_FEN,
        depth: 14,
        elo: 3600,
        multiPV: 5,
        movetimeMs: 900,
        completeFirst: true,
        expectedMultiPV: 5,
        rescueDepth: 12,
        rescueMovetimeMs: 900,
      });
      await sleep(80);
      const resMsg = sim.sentMsgs.find((m) => m.type === 'ENGINE_RESULT');
      assert.ok(resMsg, 'Expected ENGINE_RESULT');
      assert.strictEqual(resMsg.data.isCompleteMultiPV, true);
      assert.strictEqual(resMsg.data.selectedIterationDepth, 14);
      assert.strictEqual(resMsg.data.droppedPartialDepth, 16);
      assert.strictEqual(resMsg.data.rescueUsed, false);
      assert.strictEqual(resMsg.data.lines.length, 5);
      assert.ok(resMsg.data.lines.every((l) => l.depth === 14), 'Every returned line must come from complete iteration D14');
    } finally {
      sim.cleanup();
    }
  }

  // Case B: Incomplete search triggers ONCE bounded rescue and recovers 5 lines
  {
    const seenCmds = [];
    const sim = await runOffscreenScenario((w, idx, cmd) => {
      seenCmds.push(cmd);
      setTimeout(() => {
        if (idx === 1) {
          w.onmessage({ data: 'info depth 13 multipv 1 score cp 35 pv e2e4 e7e5' });
          w.onmessage({ data: 'info depth 13 multipv 2 score cp 28 pv d2d4 d7d5' });
          w.onmessage({ data: 'bestmove e2e4' });
        } else {
          const pvs = ['e2e4 e7e5', 'd2d4 d7d5', 'g1f3 b8c6', 'c2c4 e7e5', 'b1c3 g8f6'];
          for (let i = 0; i < 5; i++) {
            w.onmessage({ data: `info depth 12 multipv ${i + 1} score cp ${38 - i * 4} pv ${pvs[i]}` });
          }
          w.onmessage({ data: 'bestmove e2e4' });
        }
      }, 10);
    });
    try {
      sim.dispatch({
        type: 'ANALYZE_FEN',
        tabId: 102,
        requestId: 8,
        fen: START_FEN,
        depth: 14,
        elo: 3600,
        multiPV: 5,
        movetimeMs: 900,
        completeFirst: true,
        expectedMultiPV: 5,
        rescueDepth: 12,
        rescueMovetimeMs: 900,
      });
      await sleep(100);
      assert.strictEqual(seenCmds.length, 2, 'Expected exactly initial go + 1 rescue go');
      assert.match(seenCmds[1], /^go depth 12 movetime 900$/);
      const resMsg = sim.sentMsgs.find((m) => m.type === 'ENGINE_RESULT');
      assert.ok(resMsg);
      assert.strictEqual(resMsg.data.rescueUsed, true);
      assert.strictEqual(resMsg.data.isCompleteMultiPV, true);
      assert.strictEqual(resMsg.data.lines.length, 5);
    } finally {
      sim.cleanup();
    }
  }

  // Case C: Bounded no-hang if rescue STILL returns <5
  {
    const seenCmds = [];
    const sim = await runOffscreenScenario((w, idx, cmd) => {
      seenCmds.push(cmd);
      setTimeout(() => {
        w.onmessage({ data: 'info depth 10 multipv 1 score cp 20 pv e2e4' });
        w.onmessage({ data: 'info depth 10 multipv 2 score cp 15 pv d2d4' });
        w.onmessage({ data: 'bestmove e2e4' });
      }, 10);
    });
    try {
      sim.dispatch({
        type: 'ANALYZE_FEN',
        tabId: 103,
        requestId: 9,
        fen: START_FEN,
        depth: 14,
        elo: 3600,
        multiPV: 5,
        movetimeMs: 900,
        completeFirst: true,
        expectedMultiPV: 5,
        rescueDepth: 12,
        rescueMovetimeMs: 900,
      });
      await sleep(100);
      assert.strictEqual(seenCmds.length, 2, 'Rescue must run at most ONCE (no hang)');
      const resMsg = sim.sentMsgs.find((m) => m.type === 'ENGINE_RESULT');
      assert.ok(resMsg);
      assert.strictEqual(resMsg.data.rescueUsed, true);
      assert.strictEqual(resMsg.data.isCompleteMultiPV, false);
      assert.strictEqual(resMsg.data.lines.length, 2);
    } finally {
      sim.cleanup();
    }
  }

  // 5B. Legal move verification across all edge FENs + Stockfish-unavailable JS-1ply fallback
  {
    const ctx = loadHumanEngineStack();
    const h = ctx.__chessio.human;
    const chess = ctx.__chessio.chess;

    for (const fen of [START_FEN, SICILIAN_BLACK_FEN, KIWIPETE_FEN, IN_CHECK_FEN, PROMOTION_FEN, EN_PASSANT_FEN]) {
      const parsed = chess.parseFEN(fen);
      const legalSet = new Set(chess.generateLegalMoves(parsed).map((m) => m.uci));

      // With Stockfish unavailable (empty lines -> calibrated JS-1ply)
      const resJs = h.selectHumanMove(fen, [], { elo: 1473, style: 'tactical', seed: 11 });
      assert.ok(resJs && legalSet.has(resJs.selectedMove), `Illegal JS-1ply move on ${fen}: ${resJs && resJs.selectedMove}`);
      assert.strictEqual(resJs.meta.calibratedModelActive, true);
      assert.strictEqual(resJs.meta.fallbackActivated, false);
      assert.strictEqual(resJs.meta.underlyingEngineSource, 'js_1ply');

      // With Top-5 Stockfish lines
      const sfLines = buildRealisticTop5Lines(ctx, fen);
      const resSf = h.selectHumanMove(fen, sfLines, { elo: 2000, style: 'aggressive', seed: 11 });
      assert.ok(resSf && legalSet.has(resSf.selectedMove), `Illegal SF-backed Human move on ${fen}: ${resSf && resSf.selectedMove}`);
      assert.strictEqual(resSf.meta.calibratedModelActive, true);
      assert.strictEqual(resSf.meta.fallbackActivated, false);
      assert.strictEqual(resSf.meta.underlyingEngineSource, 'stockfish');
    }

    // Terminal positions return null safely without throwing
    assert.strictEqual(h.selectHumanMove(MATE_FEN, [], { elo: 1200 }), null);
    assert.strictEqual(h.selectHumanMove(STALEMATE_FEN, [], { elo: 1200 }), null);

    // Programmatic legacy `{ skill }` shim ONLY when `elo` omitted
    const shimRes = h.selectHumanMove(START_FEN, [], { skill: 'expert', seed: 5 });
    assert.strictEqual(shimRes.meta.elo, 1800);
    const overrideRes = h.selectHumanMove(START_FEN, [], { elo: 1625, skill: 'beginner', seed: 5 });
    assert.strictEqual(overrideRes.meta.elo, 1625);

    // Explicit White-positive <-> Black-STM sign normalization check on Black-to-move FEN
    const blackLines = [
      { rank: 1, depth: 14, score: { type: 'cp', value: -150 }, pv: ['f8b4'] }, // best for Black (+150 STM)
      { rank: 2, depth: 14, score: { type: 'cp', value: -120 }, pv: ['g8f6'] },
      { rank: 3, depth: 14, score: { type: 'cp', value: -90 }, pv: ['d7d6'] },
      { rank: 4, depth: 14, score: { type: 'cp', value: 0 }, pv: ['f8c5'] },
      { rank: 5, depth: 14, score: { type: 'cp', value: 220 }, pv: ['d8h4'] }, // blunder for Black (-220 STM, loss 370)
    ];
    const black2400 = h.scorePosition(SICILIAN_BLACK_FEN, blackLines, { elo: 2400, style: 'balanced' });
    const candBestBlack = black2400.candidates.find((c) => c.uci === 'f8b4');
    const candBadBlack = black2400.candidates.find((c) => c.uci === 'd8h4');
    assert.strictEqual(candBestBlack.estCpLoss, 0);
    assert.strictEqual(candBadBlack.estCpLoss, 370);
    assert.ok(candBestBlack.probability > candBadBlack.probability * 10, 'White-positive eval must invert cleanly for Black STM');
  }

  // 5C. Safe legal fallback diagnostics when human modules/params unavailable (never legacy tier logic!)
  {
    const ctxBroken = loadHumanEngineStack({ omitParams: true });
    const hBroken = ctxBroken.__chessio.human;
    const chessBroken = ctxBroken.__chessio.chess;
    const legalSet = new Set(chessBroken.generateLegalMoves(chessBroken.parseFEN(KIWIPETE_FEN)).map((m) => m.uci));
    const fb = hBroken.selectHumanMove(KIWIPETE_FEN, [
      { rank: 1, depth: 12, score: { type: 'cp', value: 180 }, pv: ['e2a6'] },
    ], { elo: 2000, style: 'balanced' });
    assert.ok(fb && legalSet.has(fb.selectedMove));
    assert.strictEqual(fb.meta.calibratedModelActive, false);
    assert.strictEqual(fb.meta.fallbackActivated, true);
    assert.strictEqual(fb.meta.fallbackReason, 'CALIBRATED_PARAMS_MISSING');
    assert.strictEqual(fb.provenance, 'safe_legal_fallback');
  }

  console.log('  [PASS] 5. Offscreen complete-first MultiPV, rescue, JS-1ply fallback, safe fallback & 100% legality');
}

// -----------------------------------------------------------------------------
// SECTION 6: Full `content.js` Shadow DOM UI, Legacy Control Removal, Controls & Cache Guard
// -----------------------------------------------------------------------------
async function testShadowDomIntegration() {
  // Reuse faithful DOM environment from neural UI test harness pattern
  function splitSelectors(sel) {
    return sel.split(',').map((s) => s.trim()).filter(Boolean);
  }
  function matchSimpleToken(el, token) {
    if (!el || el.nodeType !== 1) return false;
    let rem = token;
    const tagMatch = rem.match(/^([a-zA-Z0-9_-]+)/);
    if (tagMatch && !rem.startsWith('.') && !rem.startsWith('#') && !rem.startsWith('[')) {
      if ((el.tagName || '').toLowerCase() !== tagMatch[1].toLowerCase()) return false;
      rem = rem.slice(tagMatch[0].length);
    }
    while (rem.length > 0) {
      if (rem[0] === '#') {
        const m = rem.match(/^#([a-zA-Z0-9_-]+)/);
        if (!m || el.id !== m[1]) return false;
        rem = rem.slice(m[0].length);
      } else if (rem[0] === '.') {
        const m = rem.match(/^\.([a-zA-Z0-9_-]+)/);
        if (!m || !el.classList.contains(m[1])) return false;
        rem = rem.slice(m[0].length);
      } else if (rem[0] === '[') {
        const m = rem.match(/^\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]/);
        if (!m) return false;
        const val = el.getAttribute(m[1]);
        if (m[2] !== undefined ? val !== m[2] : val === null) return false;
        rem = rem.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }
  function matchesSelector(el, selector) {
    for (const part of splitSelectors(selector)) {
      const tokens = part.split(/\s+/).filter(Boolean);
      if (tokens.length === 0) continue;
      if (!matchSimpleToken(el, tokens[tokens.length - 1])) continue;
      let cur = el.parentNode;
      let ok = true;
      for (let i = tokens.length - 2; i >= 0; i--) {
        while (cur && !matchSimpleToken(cur, tokens[i])) cur = cur.parentNode;
        if (!cur) { ok = false; break; }
        cur = cur.parentNode;
      }
      if (ok) return true;
    }
    return false;
  }
  class FakeClassList {
    constructor(el) { this._el = el; this._set = new Set(); }
    _syncFromString(str) { this._set = new Set(String(str || '').split(/\s+/).filter(Boolean)); }
    _syncToAttr() { this._el._attrs.class = Array.from(this._set).join(' '); }
    add(...names) { for (const n of names) for (const p of String(n || '').split(/\s+/).filter(Boolean)) this._set.add(p); this._syncToAttr(); }
    remove(...names) { for (const n of names) this._set.delete(n); this._syncToAttr(); }
    contains(n) { return this._set.has(n); }
    toggle(n, force) {
      if (force === undefined) {
        if (this._set.has(n)) { this._set.delete(n); this._syncToAttr(); return false; }
        this._set.add(n); this._syncToAttr(); return true;
      }
      if (force) { this._set.add(n); this._syncToAttr(); return true; }
      this._set.delete(n); this._syncToAttr(); return false;
    }
  }
  class FakeElement {
    constructor(tag, doc) {
      this.nodeType = 1;
      this.tagName = String(tag || 'div').toUpperCase();
      this.ownerDocument = doc;
      this.parentNode = null;
      this.childNodes = [];
      this._attrs = {};
      this.classList = new FakeClassList(this);
      this._listeners = new Map();
      this._styleMap = new Map();
      this._value = '';
      this._text = '';
      this.disabled = false;
      this.selected = false;
      this.title = '';
      this.type = '';
      this.min = '';
      this.max = '';
      this.step = '';
      this.placeholder = '';
      this.shadowRoot = null;
      this.activeElement = null;
      this.isConnected = true;
      const el = this;
      this.style = new Proxy({}, {
        get(_, prop) {
          if (prop === 'setProperty') return (k, v) => el._styleMap.set(k, String(v));
          if (prop === 'getPropertyValue') return (k) => el._styleMap.get(k) || '';
          if (prop === 'removeProperty') return (k) => el._styleMap.delete(k);
          return el._styleMap.get(prop) || '';
        },
        set(_, prop, val) { el._styleMap.set(prop, String(val)); return true; },
      });
      this.dataset = new Proxy({}, {
        get(_, prop) { return el._attrs['data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())]; },
        set(_, prop, val) { el._attrs['data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())] = String(val); return true; },
      });
    }
    get id() { return this._attrs.id || ''; }
    set id(v) { this._attrs.id = String(v); }
    get className() { return this._attrs.class || ''; }
    set className(v) { this.classList._syncFromString(v); this._attrs.class = String(v); }
    get value() {
      if (this.tagName === 'SELECT') {
        if (this._value) return this._value;
        const opt = this.childNodes.find((c) => c.selected) || this.childNodes[0];
        return opt ? opt.value : '';
      }
      return this._value;
    }
    set value(v) { this._value = String(v); }
    get textContent() {
      if (this.childNodes.length === 0) return this._text;
      return this.childNodes.map((c) => c.textContent || '').join('');
    }
    set textContent(v) { this.childNodes = []; this._text = v == null ? '' : String(v); }
    get children() { return this.childNodes; }
    appendChild(child) {
      if (child.parentNode && child.parentNode !== this) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      if (child.tagName === 'LINK' && typeof child.onload === 'function') setTimeout(() => child.onload && child.onload(), 5);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) { this.childNodes.splice(idx, 1); child.parentNode = null; }
      return child;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    replaceChildren(...nodes) { this.childNodes = []; for (const n of nodes) this.appendChild(n); }
    setAttribute(k, v) { if (k === 'class') this.className = v; else this._attrs[k] = String(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; }
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k); }
    attachShadow() {
      this.shadowRoot = new FakeElement('#shadow-root', this.ownerDocument);
      this.shadowRoot.getElementById = (id) => this.shadowRoot.querySelector(`#${id}`);
      return this.shadowRoot;
    }
    focus() { if (this.ownerDocument) { /* noop */ } }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) { const s = this._listeners.get(type); if (s) s.delete(fn); }
    dispatchEvent(ev) {
      ev = ev || {};
      ev.target = ev.target || this;
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = ev.stopPropagation || (() => {});
      let cur = this;
      while (cur) {
        ev.currentTarget = cur;
        const s = cur._listeners && cur._listeners.get(ev.type);
        if (s) for (const fn of Array.from(s)) fn.call(cur, ev);
        cur = cur.parentNode;
      }
    }
    click() { this.dispatchEvent({ type: 'click', target: this }); }
    closest(selector) {
      let cur = this;
      while (cur) { if (matchesSelector(cur, selector)) return cur; cur = cur.parentNode; }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (matchesSelector(c, selector)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    getBoundingClientRect() { return { left: 100, top: 100, width: 320, height: 320, right: 420, bottom: 420 }; }
  }

  function createLichessDoc(initialFen) {
    const doc = {
      _el: null,
      createElement: (t) => new FakeElement(t, doc),
      createElementNS: (_ns, t) => new FakeElement(t, doc),
      body: null,
      head: null,
      getElementById: (id) => doc.body ? doc.body.querySelector(`#${id}`) : null,
      querySelector: (sel) => doc.body ? doc.body.querySelector(sel) : null,
      querySelectorAll: (sel) => doc.body ? doc.body.querySelectorAll(sel) : [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    doc.documentElement = new FakeElement('html', doc);
    doc.body = new FakeElement('body', doc);
    doc.head = new FakeElement('head', doc);
    doc.documentElement.appendChild(doc.head);
    doc.documentElement.appendChild(doc.body);
    const cgWrap = new FakeElement('div', doc);
    cgWrap.className = 'cg-wrap orientation-white';
    const cgBoard = new FakeElement('cg-board', doc);
    cgBoard.getBoundingClientRect = () => ({ left: 0, top: 0, width: 320, height: 320, right: 320, bottom: 320 });
    cgWrap.appendChild(cgBoard);
    doc.body.appendChild(cgWrap);

    function setFen(fen) {
      cgBoard.replaceChildren();
      const map = { p: 'pawn', r: 'rook', n: 'knight', b: 'bishop', q: 'queen', k: 'king' };
      const rows = fen.split(' ')[0].split('/');
      const step = 40;
      for (let r = 0; r < 8; r++) {
        let f = 0;
        for (const ch of rows[r]) {
          if (ch >= '1' && ch <= '8') { f += Number(ch); continue; }
          const color = ch === ch.toUpperCase() ? 'white' : 'black';
          const piece = new FakeElement('piece', doc);
          piece.className = `${color} ${map[ch.toLowerCase()]}`;
          piece.style.transform = `translate(${f * step}px, ${r * step}px)`;
          cgBoard.appendChild(piece);
          f += 1;
        }
      }
    }
    setFen(initialFen);
    return { doc, setFen };
  }

  const { mem, chromeStorage } = makeChromeStorageMock({
    chessio_settings: {
      schemaVersion: 2,
      engineMode: 'engine',
      humanSkill: 'expert', // legacy value -> verifies storage migration inside real content startup!
    },
  });

  const analyzeCalls = [];
  let runtimeListeners = [];

  function mountTab(fen = START_FEN) {
    const { doc, setFen } = createLichessDoc(fen);
    const timers = new Set();
    const intervals = new Set();
    const listeners = [];
    runtimeListeners = listeners;
    const localMap = new Map();

    const win = {
      location: { href: 'https://lichess.org/analysis', hostname: 'lichess.org', pathname: '/analysis' },
      innerWidth: 1280,
      innerHeight: 800,
      navigator: { clipboard: { writeText: async () => {} } },
      localStorage: {
        getItem: (k) => (localMap.has(k) ? localMap.get(k) : null),
        setItem: (k, v) => localMap.set(k, String(v)),
        removeItem: (k) => localMap.delete(k),
      },
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      addEventListener: () => {},
      removeEventListener: () => {},
      MutationObserver: class { observe() {} disconnect() {} },
      document: doc,
      console: { log: () => {}, warn: () => {}, error: () => {} },
      chrome: {
        runtime: {
          id: 'phase3uitest000',
          lastError: null,
          getURL: (p) => `chrome-extension://phase3uitest000/${p}`,
          onMessage: { addListener: (fn) => listeners.push(fn), removeListener: () => {} },
          sendMessage: async (msg) => {
            if (msg && msg.type === 'ANALYZE_FEN') {
              analyzeCalls.push(JSON.parse(JSON.stringify(msg)));
              // Respond synchronously in next micro-turn with Top-5 or partial depending on call
              setTimeout(() => {
                const lines = msg.multiPV >= 5
                  ? [
                      { rank: 1, depth: 14, score: { type: 'cp', value: 35 }, pv: ['e2e4', 'e7e5'] },
                      { rank: 2, depth: 14, score: { type: 'cp', value: 30 }, pv: ['d2d4', 'd7d5'] },
                      { rank: 3, depth: 14, score: { type: 'cp', value: 22 }, pv: ['g1f3', 'g8f6'] },
                      { rank: 4, depth: 14, score: { type: 'cp', value: 18 }, pv: ['c2c4', 'e7e5'] },
                      { rank: 5, depth: 14, score: { type: 'cp', value: 5 }, pv: ['g2g3', 'd7d5'] },
                    ]
                  : [{ rank: 1, depth: 18, score: { type: 'cp', value: 35 }, pv: ['e2e4', 'e7e5'] }];
                for (const fn of listeners) {
                  fn({
                    type: 'ENGINE_RESULT',
                    data: {
                      bestMove: lines[0].pv[0],
                      fen: msg.fen,
                      requestId: msg.requestId,
                      multiPV: msg.multiPV,
                      completeFirst: Boolean(msg.completeFirst),
                      isCompleteMultiPV: lines.length >= (msg.expectedMultiPV || msg.multiPV || 1),
                      lines,
                    },
                  }, {}, () => {});
                }
              }, 12);
            }
            return { ok: true };
          },
        },
        storage: chromeStorage,
      },
      setTimeout: (fn, ms, ...a) => { const id = setTimeout(() => { timers.delete(id); fn(...a); }, ms); timers.add(id); return id; },
      clearTimeout: (id) => { timers.delete(id); clearTimeout(id); },
      setInterval: (fn, ms, ...a) => { const id = setInterval(fn, ms, ...a); intervals.add(id); return id; },
      clearInterval: (id) => { intervals.delete(id); clearInterval(id); },
      Date, Math, JSON, Promise, Error, Number, String, Boolean, Array, Object, Map, Set, RegExp, URL,
    };
    win.window = win;
    win.globalThis = win;
    win.self = win;
    const ctx = vm.createContext(win);
    const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')).content_scripts[0].js;
    for (const rel of scripts) {
      vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx, { filename: rel });
    }
    return {
      ctx,
      setFen,
      cleanup: () => {
        for (const id of timers) clearTimeout(id);
        for (const id of intervals) clearInterval(id);
      },
    };
  }

  let tab1 = mountTab(START_FEN);
  try {
    for (let i = 0; i < 140 && (!tab1.ctx.__chessAssistantUI || analyzeCalls.length === 0); i++) {
      await sleep(25);
    }
    assert.ok(tab1.ctx.__chessAssistantUI, 'Shadow DOM UI failed to mount');
    assert.ok(analyzeCalls.length >= 1, 'Initial board observer should trigger initial ANALYZE_FEN');
    const sr = tab1.ctx.__chessAssistantUI.shadowRoot;

    // 1. Old skill-tier controls MUST NOT exist in DOM or Human settings section!
    assert.strictEqual(sr.querySelectorAll('[data-setting-human-skill]').length, 0, 'Old [data-setting-human-skill] buttons must be removed');
    assert.strictEqual(sr.getElementById('ca-human-custom-row'), null, 'Old #ca-human-custom-row must be removed');
    const humanSecEl = sr.getElementById('ca-human-settings');
    assert.ok(humanSecEl, '#ca-human-settings section must exist');
    for (const legacyLabel of ['Beginner', 'Intermediate', 'Advanced', 'Expert', 'Custom']) {
      assert.strictEqual(
        humanSecEl.querySelectorAll('button.ca-pill').some((b) => b.textContent.trim() === legacyLabel),
        false,
        `Legacy tier button "${legacyLabel}" must not exist inside #ca-human-settings`
      );
    }

    // 2. New Continuous Elo + 6 Style controls present & migrated from legacy 'expert' -> 1800!
    const slider = sr.getElementById('ca-human-rating-slider');
    const input = sr.getElementById('ca-human-elo-input');
    const titleEl = sr.getElementById('ca-human-settings-title');
    assert.ok(slider && input && titleEl, 'New Continuous Elo UI elements missing');
    assert.strictEqual(titleEl.textContent, 'Human Rating (Lichess Elo)');
    assert.strictEqual(slider.value, '1800', 'Legacy expert should initialize UI slider to 1800');
    assert.strictEqual(input.value, '1800', 'Legacy expert should initialize UI input to 1800');
    assert.strictEqual(sr.querySelectorAll('[data-elo-jump]').length, 6);
    assert.strictEqual(sr.querySelectorAll('[data-setting-human-style]').length, 6);

    // 3. Verify partial Engine Mode cache (multiPV=1) NEVER starves Human Mode of Top-5!
    sr.querySelector('[data-setting-multipv="1"]').click();
    await sleep(40); // Engine Mode populates evalCache with 1 line

    // Switch to Human Mode
    const callsBeforeHuman = analyzeCalls.length;
    sr.querySelector('[data-setting-engine-mode="human"]').click();
    for (let i = 0; i < 40 && !analyzeCalls.slice(callsBeforeHuman).some((c) => c.multiPV >= 5 && c.completeFirst === true); i++) {
      await sleep(25);
    }

    const humanReq = analyzeCalls.slice(callsBeforeHuman).find((c) => c.multiPV >= 5 && c.completeFirst === true);
    assert.ok(humanReq, `Human Mode must request completeFirst MultiPV>=5 even if 1-line Engine cache existed! Calls=${JSON.stringify(analyzeCalls)}`);
    assert.strictEqual(humanReq.expectedMultiPV, 5);
    assert.strictEqual(humanReq.movetimeMs, 900);
    assert.strictEqual(humanReq.rescueDepth, 12);
    assert.strictEqual(sr.getElementById('ca-best-label').textContent, 'Human Move');
    const guard = sr.getElementById('ca-human-guard');
    assert.ok(guard.classList.contains('ca-active'));
    guard.click();
    assert.ok(!guard.classList.contains('ca-active'));

    // 4. Test numeric input arbitrary Elo = 1473, slider sync, and invalid clamping
    input.value = '1473';
    input.dispatchEvent({ type: 'input', target: input });
    input.dispatchEvent({ type: 'change', target: input });
    await sleep(40);
    assert.strictEqual(slider.value, '1473');
    assert.strictEqual(mem.chessio_settings.humanElo, 1473);
    assert.strictEqual(sr.getElementById('ca-human-rating-badge').textContent, 'Lichess ~1473');

    // Invalid value clamps cleanly on apply without leaving out-of-range in storage
    input.value = '9999';
    input.dispatchEvent({ type: 'input', target: input });
    assert.ok(input.classList.contains('ca-invalid'));
    input.dispatchEvent({ type: 'keydown', target: input, key: 'Enter' });
    await sleep(40);
    assert.strictEqual(input.value, '2400');
    assert.strictEqual(slider.value, '2400');
    assert.strictEqual(mem.chessio_settings.humanElo, 2400);

    // 5. Numeric tick quick-jump to 2000 + Style selection must NOT alter humanElo!
    sr.querySelector('[data-elo-jump="2000"]').click();
    await sleep(40);
    assert.strictEqual(mem.chessio_settings.humanElo, 2000);
    sr.querySelector('[data-setting-human-style="aggressive"]').click();
    await sleep(40);
    assert.strictEqual(mem.chessio_settings.humanStyle, 'aggressive');
    assert.strictEqual(mem.chessio_settings.humanElo, 2000, 'Style switch MUST NOT change humanElo');

    // Sparse boundary notice activates at <600 & >=2300
    slider.value = '480';
    slider.dispatchEvent({ type: 'input', target: slider });
    slider.dispatchEvent({ type: 'change', target: slider });
    await sleep(40);
    assert.ok(sr.getElementById('ca-human-summary').classList.contains('ca-boundary-warn'));

    // Restore 2000 + defensive and verify Engine <-> Human <-> Neural visibility + reload persistence
    slider.value = '2000';
    slider.dispatchEvent({ type: 'change', target: slider });
    sr.querySelector('[data-setting-human-style="defensive"]').click();
    await sleep(40);
    assert.ok(!sr.getElementById('ca-human-settings').classList.contains('ca-hidden'));

    // Switching to Neural hides Human section without overwriting humanElo/humanStyle
    sr.querySelector('[data-setting-engine-mode="neural"]').click();
    await sleep(40);
    assert.ok(sr.getElementById('ca-human-settings').classList.contains('ca-hidden'));
    assert.strictEqual(mem.chessio_settings.humanElo, 2000);
    assert.strictEqual(mem.chessio_settings.humanStyle, 'defensive');

    // Engine and Human styles persist independently.
    sr.querySelector('[data-setting-engine-mode="engine"]').click();
    await sleep(40);
    assert.ok(sr.getElementById('ca-human-settings').classList.contains('ca-hidden'));
    assert.strictEqual(sr.querySelectorAll('[data-setting-engine-style]').length, 6);
    assert.ok(!sr.getElementById('ca-engine-style-block').classList.contains('ca-hidden'));
    sr.querySelector('[data-setting-engine-style="tactical"]').click();
    await sleep(50);
    assert.strictEqual(mem.chessio_settings.engineStyle, 'tactical');
    assert.strictEqual(mem.chessio_settings.humanStyle, 'defensive');
    sr.querySelector('[data-setting-engine-mode="human"]').click();
    await sleep(180); // wait past debounce persist if any
  } finally {
    tab1.cleanup();
  }

  let tab2 = mountTab(START_FEN);
  try {
    for (let i = 0; i < 60 && !tab2.ctx.__chessAssistantUI; i++) await sleep(20);
    const sr2 = tab2.ctx.__chessAssistantUI.shadowRoot;
    assert.ok(!sr2.getElementById('ca-human-guard').classList.contains('ca-active'));
    assert.strictEqual(sr2.getElementById('ca-human-elo-input').value, '2000', 'Reloaded tab must restore humanElo=2000');
    assert.strictEqual(sr2.getElementById('ca-human-rating-slider').value, '2000');
    assert.ok(!sr2.getElementById('ca-engine-style-block').classList.contains('ca-hidden'));
    assert.ok(sr2.querySelector('[data-setting-engine-style="tactical"]').classList.contains('ca-active'));
    assert.ok(sr2.querySelector('[data-setting-human-style="defensive"]').classList.contains('ca-active'));
    assert.ok(sr2.querySelector('[data-setting-engine-mode="engine"]').classList.contains('ca-active'));
  } finally {
    tab2.cleanup();
  }

  console.log('  [PASS] 6. Shadow DOM UI (old tiers removed, slider/input/tick sync, cache guard & reload persistence)');
}

function testBlunderGuard() {
  const ctx = loadHumanEngineStack();
  const h = ctx.__chessio.human;
  // Li game after 33...Bxb5. Bundled Stockfish Lite, MultiPV 5, depth 14.
  const fen = '4R3/ppp2n2/7p/1b2pk2/P2P1p1P/2P1pP2/7N/7K w - - 0 34';
  const lines = ['e8g8','e8e7','e8f8','a4b5','h2g4'].map((uci, i) => ({
    rank: i + 1, depth: 14, pv: [uci],
    score: {type: 'cp', value: [-246,-555,-562,-564,-594][i]},
  }));
  for (const elo of [400, 1200, 2000, 2400]) {
    const original = h.scorePosition(fen, lines, {elo, blunderGuard: false});
    const old = original.candidates.find(c => c.uci === 'a4b5').probability;
    assert.ok(old > 0);
    for (const style of ['balanced','aggressive','defensive','positional','tactical','risky']) {
      const result = h.selectHumanMove(fen, lines, {elo, style, blunderGuard:true, rng: () => 0.999999});
      assert.strictEqual(result.selectedMove, 'e8g8');
      assert.strictEqual(result.probability, 1);
      assert.strictEqual(result.meta.blunderGuard, true);
    }
    console.log('34.axb5 at', elo, old, '-> 0');
  }
  const start = ctx.__chessio.chess.START_FEN;
  const quiet = ['e2e4','d2d4','g1f3','c2c4','a2a3'].map((uci,i) => ({
    rank:i+1, depth:14, pv:[uci], score:{type:'cp',value:20-i*12},
  }));
  let lastLoss = Infinity;
  for (const elo of [400, 800, 1200, 1600, 2000, 2400]) {
    const sc = h.scorePosition(start, quiet, {elo, blunderGuard:true});
    const loss = sc.candidates.reduce((s,c) => s+c.probability*c.estCpLoss, 0);
    assert.ok(loss < lastLoss, 'Guarded move quality should improve across these rating anchors');
    lastLoss = loss;
  }
  const black = h.selectHumanMove(start.replace(' w ', ' b '), [
    {rank:1, depth:14, pv:['e7e5'], score:{type:'cp',value:-20}},
    {rank:2, depth:14, pv:['f7f6'], score:{type:'mate',value:2}},
  ], {elo:400, blunderGuard:true, rng: () => 0});
  assert.strictEqual(black.selectedMove, 'e7e5');
  for (const input of [quiet, [], quiet.slice(0, 2)]) {
    const sc = h.scorePosition(start, input, {elo:2000, blunderGuard:true});
    assert.ok(sc.candidates.filter(c => c.probability > 0).length > 1);
    assert.ok(Math.abs(sc.candidates.reduce((s,c) => s+c.probability,0)-1) < 1e-9);
  }
  const mate = h.selectHumanMove('7k/8/5KQ1/8/8/8/8/8 w - - 0 1', [], {elo:400, blunderGuard:true});
  assert.strictEqual(mate.selectedMove, 'g6g7');
  console.log('  [PASS] Blunder protection, rating anchors, mate and fallback checks');
}

async function runAll() {
  testBlunderGuard();
  console.log('=== Chessio 2.0 M4.1 Phase 3 — Human Mode Integration Suite ===\n');
  await testStorageMigration();
  testManifestBackgroundAndCleanliness();
  testContinuousEloAndCalibration();
  testStylesAndStrengthParity();
  await testOffscreenCompleteFirstAndFallbacks();
  await testShadowDomIntegration();
  console.log('\nPASS: All 6 M4.1 Phase 3 Human Mode integration sections passed.');
}

runAll().catch((err) => {
  console.error('\nFAIL:', err);
  process.exitCode = 1;
});
