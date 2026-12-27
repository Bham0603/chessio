// =============================================================================
// src/core/storage.js — Centralized Settings Manager
// =============================================================================
// Manages persistent Chessio preferences via chrome.storage.local with:
//   - Schema versioning & forward migration
//   - Strict field validation and range clamping
//   - Debounced persistence & change listeners
//   - Safe fallback to memory / localStorage when chrome.storage is unavailable
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  const STORAGE_KEY = 'chessio_settings';
  const FALLBACK_KEY = 'chessio_settings_fallback_v1';
  const SCHEMA_VERSION = 2;

  const VALID_LAYOUT_MODES = ['full', 'compact'];
  const VALID_DOCKS = ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'free'];
  const VALID_THEMES = ['smoked-obsidian', 'midnight-slate', 'carbon-emerald', 'graphite-silver', 'royal-amethyst', 'frosted-light'];
  const VALID_ACCENTS = ['emerald', 'sky', 'silver', 'amber', 'violet', 'rose'];
  const VALID_DENSITIES = ['comfortable', 'compact'];
  const VALID_BOARD_THEMES = ['auto', 'classic-wood', 'slate-blue', 'tournament-green', 'smoked-monochrome', 'midnight-walnut'];
  const VALID_ARROW_STYLES = ['classic', 'accent', 'monochrome'];
  const VALID_SOUND_SCOPES = ['all', 'results', 'actions'];
  const VALID_PLAYER_COLORS = ['auto', 'white', 'black'];
  const VALID_BOARD_ORIENTATIONS = ['auto', 'white', 'black'];
  const VALID_ENGINE_MODES = ['engine', 'human', 'neural'];
  const VALID_NEURAL_MODEL_VERSIONS = ['v2c', 'v1'];
  const MIN_HUMAN_ELO = 400;
  const MAX_HUMAN_ELO = 2400;
  const DEFAULT_HUMAN_ELO = 1200;
  const LEGACY_SKILL_ELO_MAP = {
    beginner: 600,
    intermediate: 1000,
    advanced: 1400,
    expert: 1800,
  };
  const VALID_HUMAN_STYLES = ['balanced', 'aggressive', 'defensive', 'positional', 'tactical', 'risky'];
  const VALID_BLIND_PRESETS = ['hide_all', 'hide_opponent', 'hide_own'];
  const VALID_PUZZLE_DIFFS = ['all', 'beginner', 'intermediate', 'advanced'];
  const VALID_PUZZLE_THEMES = [
    'all',
    'mate_in_n',
    'mate_in_1',
    'mate_in_2',
    'mate_in_3',
    'fork',
    'pin',
    'skewer',
    'discovered_attack',
  ];
  const VALID_LEARNING_LEVELS = ['beginner', 'intermediate', 'advanced'];
  const VALID_EXPLANATION_DETAILS = ['concise', 'detailed'];
  const VALID_GRAPH_SOURCES = ['active', 'stockfish', 'neural', 'both'];

  const DEFAULT_SHORTCUTS = {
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
  };

  const DEFAULTS = {
    schemaVersion: SCHEMA_VERSION,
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
    engineMode: 'engine',
    neuralModelVersion: 'v2c',
    neuralTimeMs: 500,
    humanElo: DEFAULT_HUMAN_ELO,
    humanStyle: 'balanced',
    engineStyle: 'balanced',
    humanBlunderGuard: true,
    suggestionMode: false,
    showExplanations: true,
    suggestionQuizMode: false,
    threatDetection: false,
    threatOverlays: {
      checksAndMates: true,
      hanging: true,
      tactics: true,
      attacked: true,
    },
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
    puzzleStats: {
      solved: 0,
      failed: 0,
      streak: 0,
      bestStreak: 0,
      solvedIds: [],
      recent: [],
    },
    myMovesOnly: true,
    playerColor: 'auto',
    boardOrientation: 'auto',
    soundEnabled: false,
    soundVolume: 0.35,
    soundScope: 'all',
    notificationsEnabled: true,
    shortcuts: { ...DEFAULT_SHORTCUTS },
  };

  function clamp(num, min, max, fallback) {
    if (typeof num !== 'number' || Number.isNaN(num) || !Number.isFinite(num)) {
      return fallback;
    }
    return Math.min(max, Math.max(min, num));
  }

  function cloneDefaults() {
    return {
      ...DEFAULTS,
      position: { ...DEFAULTS.position },
      threatOverlays: { ...DEFAULTS.threatOverlays },
      puzzleStats: {
        ...DEFAULTS.puzzleStats,
        solvedIds: [],
        recent: [],
      },
      shortcuts: { ...DEFAULT_SHORTCUTS },
    };
  }

  function parseFiniteNumber(val) {
    if (typeof val === 'number' && !Number.isNaN(val) && Number.isFinite(val)) return val;
    if (typeof val === 'string' && val.trim() !== '') {
      const n = Number(val);
      if (!Number.isNaN(n) && Number.isFinite(n)) return n;
    }
    return null;
  }

  /**
   * Idempotently resolve canonical `humanElo` (400..2400, default 1200) from either
   * already-migrated records or legacy v1/v2 `humanSkill` + `humanCustomRating` records.
   */
  function migrateHumanEloFromLegacy(raw) {
    if (!raw || typeof raw !== 'object') return DEFAULT_HUMAN_ELO;

    // Already migrated or explicitly written `humanElo` takes priority (idempotent!)
    if (Object.prototype.hasOwnProperty.call(raw, 'humanElo') && raw.humanElo !== undefined && raw.humanElo !== null) {
      const explicitNum = parseFiniteNumber(raw.humanElo);
      if (explicitNum !== null) {
        return Math.round(clamp(explicitNum, MIN_HUMAN_ELO, MAX_HUMAN_ELO, DEFAULT_HUMAN_ELO));
      }
      return DEFAULT_HUMAN_ELO;
    }

    const legacySkill = typeof raw.humanSkill === 'string' ? raw.humanSkill.toLowerCase().trim() : '';
    const customNum = parseFiniteNumber(raw.humanCustomRating);

    if (legacySkill === 'custom') {
      if (customNum !== null) {
        return Math.round(clamp(customNum, MIN_HUMAN_ELO, MAX_HUMAN_ELO, DEFAULT_HUMAN_ELO));
      }
      return DEFAULT_HUMAN_ELO;
    }

    if (legacySkill && Object.prototype.hasOwnProperty.call(LEGACY_SKILL_ELO_MAP, legacySkill)) {
      return LEGACY_SKILL_ELO_MAP[legacySkill];
    }

    if (customNum !== null) {
      return Math.round(clamp(customNum, MIN_HUMAN_ELO, MAX_HUMAN_ELO, DEFAULT_HUMAN_ELO));
    }

    return DEFAULT_HUMAN_ELO;
  }

  /**
   * Migrate settings from older or unversioned schemas to SCHEMA_VERSION.
   */
  function migrateSettings(raw) {
    if (!raw || typeof raw !== 'object') return cloneDefaults();
    const migrated = { ...raw };
    const version = typeof migrated.schemaVersion === 'number' ? migrated.schemaVersion : 0;

    if (version < 1) {
      migrated.schemaVersion = 1;
    }
    if (version < 2) {
      migrated.neuralModelVersion = VALID_NEURAL_MODEL_VERSIONS.includes(migrated.neuralModelVersion)
        ? migrated.neuralModelVersion
        : DEFAULTS.neuralModelVersion;
      migrated.schemaVersion = 2;
    }

    // M4.1 Phase 3 Continuous Elo field migration (idempotent, preserves schemaVersion = 2)
    migrated.humanElo = migrateHumanEloFromLegacy(migrated);
    delete migrated.humanSkill;
    delete migrated.humanCustomRating;

    return migrated;
  }

  /**
   * Validate and sanitize a raw settings object against defaults and bounds.
   */
  function validateSettings(raw) {
    const migrated = migrateSettings(raw);
    const out = cloneDefaults();

    if (VALID_LAYOUT_MODES.includes(migrated.layoutMode)) {
      out.layoutMode = migrated.layoutMode;
    }
    if (VALID_DOCKS.includes(migrated.dock)) {
      out.dock = migrated.dock;
    }
    if (migrated.position && typeof migrated.position === 'object') {
      const px = migrated.position.x;
      const py = migrated.position.y;
      out.position = {
        x: typeof px === 'number' && Number.isFinite(px) ? Math.round(px) : null,
        y: typeof py === 'number' && Number.isFinite(py) ? Math.round(py) : null,
      };
    }

    out.width = Math.round(clamp(migrated.width, 280, 520, DEFAULTS.width));
    out.height = (typeof migrated.height === 'number' && Number.isFinite(migrated.height))
      ? Math.round(clamp(migrated.height, 260, 860, 540))
      : null;
    if (VALID_DENSITIES.includes(migrated.panelDensity)) {
      out.panelDensity = migrated.panelDensity;
    }
    out.minimized = typeof migrated.minimized === 'boolean' ? migrated.minimized : DEFAULTS.minimized;
    out.visible = typeof migrated.visible === 'boolean' ? migrated.visible : DEFAULTS.visible;
    out.pinned = typeof migrated.pinned === 'boolean' ? migrated.pinned : DEFAULTS.pinned;

    if (VALID_THEMES.includes(migrated.theme)) {
      out.theme = migrated.theme;
    }
    if (VALID_ACCENTS.includes(migrated.accentColor)) {
      out.accentColor = migrated.accentColor;
    }

    out.opacity = Math.round(clamp(migrated.opacity, 0.55, 0.98, DEFAULTS.opacity) * 100) / 100;
    out.blur = Math.round(clamp(migrated.blur, 0, 32, DEFAULTS.blur));
    if (VALID_BOARD_THEMES.includes(migrated.boardTheme)) {
      out.boardTheme = migrated.boardTheme;
    }
    out.boardShowCoords = typeof migrated.boardShowCoords === 'boolean'
      ? migrated.boardShowCoords
      : DEFAULTS.boardShowCoords;
    out.showArrows = typeof migrated.showArrows === 'boolean'
      ? migrated.showArrows
      : DEFAULTS.showArrows;
    if (VALID_ARROW_STYLES.includes(migrated.arrowStyle)) {
      out.arrowStyle = migrated.arrowStyle;
    }
    out.arrowOpacity = Math.round(clamp(migrated.arrowOpacity, 0.35, 1, DEFAULTS.arrowOpacity) * 100) / 100;
    out.elo = Math.round(clamp(migrated.elo, 250, 3600, DEFAULTS.elo));
    out.depth = Math.round(clamp(migrated.depth, 10, 24, DEFAULTS.depth));
    out.multiPV = Math.round(clamp(migrated.multiPV, 1, 5, DEFAULTS.multiPV));
    out.hashMB = [16, 32, 64].includes(migrated.hashMB) ? migrated.hashMB : DEFAULTS.hashMB;
    out.autoAnalysis = typeof migrated.autoAnalysis === 'boolean' ? migrated.autoAnalysis : DEFAULTS.autoAnalysis;
    if (VALID_ENGINE_MODES.includes(migrated.engineMode)) {
      out.engineMode = migrated.engineMode;
    }
    if (VALID_NEURAL_MODEL_VERSIONS.includes(migrated.neuralModelVersion)) {
      out.neuralModelVersion = migrated.neuralModelVersion;
    }
    if ([50, 500, 1500].includes(migrated.neuralTimeMs)) out.neuralTimeMs = migrated.neuralTimeMs;
    out.humanElo = Math.round(clamp(migrated.humanElo, MIN_HUMAN_ELO, MAX_HUMAN_ELO, DEFAULTS.humanElo));
    if (VALID_HUMAN_STYLES.includes(migrated.engineStyle)) out.engineStyle = migrated.engineStyle;
    if (VALID_HUMAN_STYLES.includes(migrated.humanStyle)) {
      out.humanStyle = migrated.humanStyle;
    }
    out.humanBlunderGuard = migrated.humanBlunderGuard !== false;
    out.suggestionMode = typeof migrated.suggestionMode === 'boolean' ? migrated.suggestionMode : DEFAULTS.suggestionMode;
    out.showExplanations = typeof migrated.showExplanations === 'boolean' ? migrated.showExplanations : DEFAULTS.showExplanations;
    out.suggestionQuizMode = typeof migrated.suggestionQuizMode === 'boolean' ? migrated.suggestionQuizMode : DEFAULTS.suggestionQuizMode;
    out.threatDetection = typeof migrated.threatDetection === 'boolean' ? migrated.threatDetection : DEFAULTS.threatDetection;
    if (migrated.threatOverlays && typeof migrated.threatOverlays === 'object') {
      for (const k of Object.keys(DEFAULTS.threatOverlays)) {
        if (typeof migrated.threatOverlays[k] === 'boolean') {
          out.threatOverlays[k] = migrated.threatOverlays[k];
        }
      }
    }
    out.blindMode = typeof migrated.blindMode === 'boolean' ? migrated.blindMode : DEFAULTS.blindMode;
    if (VALID_BLIND_PRESETS.includes(migrated.blindPreset)) {
      out.blindPreset = migrated.blindPreset;
    }
    out.blindHideCoords = typeof migrated.blindHideCoords === 'boolean' ? migrated.blindHideCoords : DEFAULTS.blindHideCoords;
    out.blindHideArrows = typeof migrated.blindHideArrows === 'boolean' ? migrated.blindHideArrows : DEFAULTS.blindHideArrows;
    out.puzzleMode = typeof migrated.puzzleMode === 'boolean' ? migrated.puzzleMode : DEFAULTS.puzzleMode;
    if (VALID_PUZZLE_DIFFS.includes(migrated.puzzleDifficulty)) {
      out.puzzleDifficulty = migrated.puzzleDifficulty;
    }
    if (VALID_PUZZLE_THEMES.includes(migrated.puzzleTheme)) {
      out.puzzleTheme = migrated.puzzleTheme;
    }
    out.advancedAnalysis = typeof migrated.advancedAnalysis === 'boolean' ? migrated.advancedAnalysis : DEFAULTS.advancedAnalysis;
    out.analysisDeepDepth = Math.round(clamp(migrated.analysisDeepDepth, 20, 24, DEFAULTS.analysisDeepDepth));
    out.analysisShowGraph = typeof migrated.analysisShowGraph === 'boolean' ? migrated.analysisShowGraph : DEFAULTS.analysisShowGraph;
    out.analysisShowInsights = typeof migrated.analysisShowInsights === 'boolean' ? migrated.analysisShowInsights : DEFAULTS.analysisShowInsights;
    if (VALID_GRAPH_SOURCES.includes(migrated.analysisGraphSource)) {
      out.analysisGraphSource = migrated.analysisGraphSource;
    }
    out.aiCoachEnabled = typeof migrated.aiCoachEnabled === 'boolean' ? migrated.aiCoachEnabled : DEFAULTS.aiCoachEnabled;
    out.learningLevel = VALID_LEARNING_LEVELS.includes(migrated.learningLevel) ? migrated.learningLevel : DEFAULTS.learningLevel;
    out.coachModeEnabled = typeof migrated.coachModeEnabled === 'boolean' ? migrated.coachModeEnabled : DEFAULTS.coachModeEnabled;
    out.explanationDetail = VALID_EXPLANATION_DETAILS.includes(migrated.explanationDetail) ? migrated.explanationDetail : DEFAULTS.explanationDetail;
    out.llmProviderEnabled = typeof migrated.llmProviderEnabled === 'boolean' ? migrated.llmProviderEnabled : DEFAULTS.llmProviderEnabled;
    out.externalAnalysisConsent = typeof migrated.externalAnalysisConsent === 'boolean' ? migrated.externalAnalysisConsent : DEFAULTS.externalAnalysisConsent;
    out.autoSaveCompletedGames = typeof migrated.autoSaveCompletedGames === 'boolean' ? migrated.autoSaveCompletedGames : DEFAULTS.autoSaveCompletedGames;
    out.librarySortOrder = ['newest', 'oldest', 'result'].includes(migrated.librarySortOrder) ? migrated.librarySortOrder : DEFAULTS.librarySortOrder;
    if (migrated.puzzleStats && typeof migrated.puzzleStats === 'object') {
      const ps = migrated.puzzleStats;
      out.puzzleStats = {
        solved: Math.max(0, Math.round(clamp(ps.solved, 0, 1000000, 0))),
        failed: Math.max(0, Math.round(clamp(ps.failed, 0, 1000000, 0))),
        streak: Math.max(0, Math.round(clamp(ps.streak, 0, 1000000, 0))),
        bestStreak: Math.max(0, Math.round(clamp(ps.bestStreak, 0, 1000000, 0))),
        solvedIds: Array.isArray(ps.solvedIds)
          ? ps.solvedIds.filter((x) => typeof x === 'string' && x.length <= 64).slice(-100)
          : [],
        recent: Array.isArray(ps.recent)
          ? ps.recent
              .filter((r) => r && typeof r === 'object' && typeof r.id === 'string')
              .slice(0, 25)
              .map((r) => ({
                id: String(r.id).slice(0, 64),
                title: String(r.title || '').slice(0, 64),
                theme: String(r.theme || '').slice(0, 32),
                difficulty: String(r.difficulty || '').slice(0, 24),
                solved: !!r.solved,
                ts: typeof r.ts === 'number' && Number.isFinite(r.ts) ? r.ts : 0,
              }))
          : [],
      };
    }
    out.myMovesOnly = typeof migrated.myMovesOnly === 'boolean' ? migrated.myMovesOnly : DEFAULTS.myMovesOnly;
    if (VALID_PLAYER_COLORS.includes(migrated.playerColor)) {
      out.playerColor = migrated.playerColor;
    }
    if (VALID_BOARD_ORIENTATIONS.includes(migrated.boardOrientation)) {
      out.boardOrientation = migrated.boardOrientation;
    }
    out.soundEnabled = typeof migrated.soundEnabled === 'boolean' ? migrated.soundEnabled : DEFAULTS.soundEnabled;
    out.soundVolume = Math.round(clamp(migrated.soundVolume, 0, 1, DEFAULTS.soundVolume) * 100) / 100;
    if (VALID_SOUND_SCOPES.includes(migrated.soundScope)) {
      out.soundScope = migrated.soundScope;
    }
    out.notificationsEnabled = typeof migrated.notificationsEnabled === 'boolean'
      ? migrated.notificationsEnabled
      : DEFAULTS.notificationsEnabled;

    if (migrated.shortcuts && typeof migrated.shortcuts === 'object') {
      for (const key of Object.keys(DEFAULT_SHORTCUTS)) {
        const val = migrated.shortcuts[key];
        if (typeof val === 'string' && val.trim().length > 0 && val.trim().length <= 32) {
          out.shortcuts[key] = val.trim();
        }
      }
    }

    out.schemaVersion = SCHEMA_VERSION;
    return out;
  }

  let currentSettings = cloneDefaults();
  const listeners = new Set();
  const selfWrittenSnapshots = [];
  let saveTimer = null;

  function diffChangedKeys(prev, next) {
    const keys = [];
    const seen = new Set([...Object.keys(prev || {}), ...Object.keys(next || {})]);
    for (const k of seen) {
      if (JSON.stringify(prev ? prev[k] : undefined) !== JSON.stringify(next ? next[k] : undefined)) {
        keys.push(k);
      }
    }
    return keys;
  }

  function recordSelfSnapshot(settings) {
    const now = Date.now();
    const json = JSON.stringify(settings);
    while (selfWrittenSnapshots.length > 0 && now - selfWrittenSnapshots[0].ts > 1500) {
      selfWrittenSnapshots.shift();
    }
    selfWrittenSnapshots.push({ json, ts: now });
    if (selfWrittenSnapshots.length > 10) {
      selfWrittenSnapshots.shift();
    }
  }

  function consumeSelfSnapshot(settings) {
    const now = Date.now();
    const json = JSON.stringify(settings);
    while (selfWrittenSnapshots.length > 0 && now - selfWrittenSnapshots[0].ts > 1500) {
      selfWrittenSnapshots.shift();
    }
    const idx = selfWrittenSnapshots.findIndex((entry) => entry.json === json);
    if (idx !== -1) {
      selfWrittenSnapshots.splice(idx, 1);
      return true;
    }
    return false;
  }

  function hasChromeStorage() {
    return typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;
  }

  function readFallback() {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(FALLBACK_KEY);
        if (raw) return JSON.parse(raw);
      }
    } catch (_) { /* ignore storage errors */ }
    return null;
  }

  function writeFallback(settings) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(FALLBACK_KEY, JSON.stringify(settings));
      }
    } catch (_) { /* ignore storage errors */ }
  }

  async function load() {
    let raw = null;
    if (hasChromeStorage()) {
      try {
        const res = await chrome.storage.local.get([STORAGE_KEY]);
        raw = res ? res[STORAGE_KEY] : null;
      } catch (_) {
        raw = readFallback();
      }
    } else {
      raw = readFallback();
    }

    currentSettings = validateSettings(raw);
    if (
      raw &&
      typeof raw === 'object' &&
      (
        raw.humanElo !== currentSettings.humanElo ||
        Object.prototype.hasOwnProperty.call(raw, 'humanSkill') ||
        Object.prototype.hasOwnProperty.call(raw, 'humanCustomRating')
      )
    ) {
      persistNow(currentSettings);
    }
    return get();
  }

  function persistNow(settings) {
    writeFallback(settings);
    if (hasChromeStorage()) {
      recordSelfSnapshot(settings);
      try {
        chrome.storage.local.set({ [STORAGE_KEY]: settings }, () => {
          if (chrome.runtime && chrome.runtime.lastError) {
            void chrome.runtime.lastError;
          }
        });
      } catch (_) { /* fallback already written */ }
    }
  }

  function update(partial, immediate = false) {
    const prev = currentSettings;
    const merged = {
      ...currentSettings,
      ...partial,
      position: partial.position
        ? { ...currentSettings.position, ...partial.position }
        : { ...currentSettings.position },
      threatOverlays: partial.threatOverlays
        ? { ...currentSettings.threatOverlays, ...partial.threatOverlays }
        : { ...currentSettings.threatOverlays },
      puzzleStats: partial.puzzleStats
        ? {
            ...currentSettings.puzzleStats,
            ...partial.puzzleStats,
            solvedIds: Array.isArray(partial.puzzleStats.solvedIds)
              ? partial.puzzleStats.solvedIds.slice(-100)
              : (currentSettings.puzzleStats.solvedIds || []).slice(),
            recent: Array.isArray(partial.puzzleStats.recent)
              ? partial.puzzleStats.recent.slice(0, 25)
              : (currentSettings.puzzleStats.recent || []).slice(),
          }
        : {
            ...currentSettings.puzzleStats,
            solvedIds: (currentSettings.puzzleStats.solvedIds || []).slice(),
            recent: (currentSettings.puzzleStats.recent || []).slice(),
          },
      shortcuts: partial.shortcuts
        ? { ...currentSettings.shortcuts, ...partial.shortcuts }
        : { ...currentSettings.shortcuts },
    };
    currentSettings = validateSettings(merged);
    const changedKeys = diffChangedKeys(prev, currentSettings);

    for (const fn of listeners) {
      try {
        fn(get(), { external: false, changedKeys });
      } catch (_) { /* listener error isolated */ }
    }

    clearTimeout(saveTimer);
    if (immediate) {
      persistNow(currentSettings);
    } else {
      saveTimer = setTimeout(() => persistNow(currentSettings), 150);
    }
    return get();
  }

  function get() {
    return {
      ...currentSettings,
      position: { ...currentSettings.position },
      threatOverlays: { ...currentSettings.threatOverlays },
      puzzleStats: {
        ...currentSettings.puzzleStats,
        solvedIds: (currentSettings.puzzleStats.solvedIds || []).slice(),
        recent: (currentSettings.puzzleStats.recent || []).slice(),
      },
      shortcuts: { ...currentSettings.shortcuts },
    };
  }

  function reset() {
    const prev = currentSettings;
    clearTimeout(saveTimer);
    currentSettings = cloneDefaults();
    persistNow(currentSettings);
    const changedKeys = diffChangedKeys(prev, currentSettings);
    for (const fn of listeners) {
      try {
        fn(get(), { external: false, changedKeys });
      } catch (_) { /* ignore */ }
    }
    return get();
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function resetShortcuts() {
    return update({ shortcuts: { ...DEFAULT_SHORTCUTS } }, true);
  }

  // Live cross-tab synchronization via chrome.storage.onChanged
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === 'function') {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes[STORAGE_KEY]) return;
      const incoming = validateSettings(changes[STORAGE_KEY].newValue);
      if (consumeSelfSnapshot(incoming)) return;
      const oldRaw = changes[STORAGE_KEY].oldValue && typeof changes[STORAGE_KEY].oldValue === 'object'
        ? validateSettings(changes[STORAGE_KEY].oldValue)
        : null;
      if (
        (currentSettings.playerColor === 'white' || currentSettings.playerColor === 'black') &&
        incoming.playerColor === 'auto'
      ) {
        const changedFromOld = oldRaw
          ? diffChangedKeys(oldRaw, incoming)
          : diffChangedKeys(currentSettings, incoming);
        const isExclusiveAutoReset =
          changedFromOld.length === 1 && changedFromOld[0] === 'playerColor';
        if (!isExclusiveAutoReset) {
          incoming.playerColor = currentSettings.playerColor;
        }
      }
      if (JSON.stringify(incoming) === JSON.stringify(currentSettings)) return;
      const changedKeys = diffChangedKeys(currentSettings, incoming);
      currentSettings = incoming;
      writeFallback(currentSettings);
      for (const fn of listeners) {
        try {
          fn(get(), { external: true, changedKeys });
        } catch (_) { /* listener error isolated */ }
      }
    });
  }

  ns.storage = {
    SCHEMA_VERSION,
    DEFAULTS: cloneDefaults(),
    VALID_THEMES,
    VALID_ACCENTS,
    VALID_DENSITIES,
    VALID_BOARD_THEMES,
    VALID_ARROW_STYLES,
    VALID_SOUND_SCOPES,
    VALID_DOCKS,
    VALID_PLAYER_COLORS,
    VALID_BOARD_ORIENTATIONS,
    VALID_ENGINE_MODES,
    VALID_NEURAL_MODEL_VERSIONS,
    MIN_HUMAN_ELO,
    MAX_HUMAN_ELO,
    DEFAULT_HUMAN_ELO,
    LEGACY_SKILL_ELO_MAP,
    VALID_HUMAN_STYLES,
    migrateHumanEloFromLegacy,
    VALID_BLIND_PRESETS,
    VALID_PUZZLE_DIFFS,
    VALID_PUZZLE_THEMES,
    VALID_LEARNING_LEVELS,
    VALID_EXPLANATION_DETAILS,
    load,
    get,
    update,
    reset,
    resetShortcuts,
    subscribe,
    validateSettings,
    migrateSettings,
  };
})(typeof window !== 'undefined' ? window : globalThis);
