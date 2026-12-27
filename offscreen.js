// =============================================================================
// offscreen.js — Stockfish WASM Engine Host (Chessio 2.0 Engine Center)
// =============================================================================
// Hybrid approach: Tries Web Worker first (standard non-blocking Stockfish.js).
// Falls back to Module API if Worker fails (some Chrome extension configs block Workers).
//
// Coordinates single-instance Stockfish execution across multiple tabs using
// per-tab request queues, requestId correlation, White-positive score
// normalization, and clean search cancellation.
// =============================================================================

let stockfishWorker = null;
let engineModule = null;
let isEngineReady = false;
let isInitializing = false;
let pvLines = {};
let pvLinesByDepth = {};
let pendingCommands = [];

// Module mode: serial command queue
let moduleCommandQueue = [];
let moduleCommandRunning = false;

// Track if Worker ever responded
let workerResponded = false;
let workerFallbackTimer = null;

// Search lifecycle & multi-tab queue
let isSearching = false;
let stopSentForCurrent = false;
let activeSearch = null; // { fen, depth, elo, multiPV, hashMB, tabId, requestId }
let terminalInfoScore = null;
let searchQueue = [];    // FIFO across distinct tabs; newest request replaces older for same tabId

// Cached UCI option state to avoid redundant setoption calls
let currentMultiPV = 3;
let currentHashMB = 16;

// Strict MV3 background service worker sender authentication
const STOCKFISH_BACKGROUND_SCRIPT = 'background.js';
const STOCKFISH_HANDLED_TYPES = new Set([
  'PING_ENGINE',
  'ANALYZE_FEN',
  'STOP_ENGINE',
  'TAB_CLOSED',
  'RESTART_ENGINE',
]);

function isTrustedBackgroundSender(sender) {
  if (
    typeof chrome === 'undefined' ||
    !chrome ||
    !chrome.runtime ||
    typeof chrome.runtime.id !== 'string' ||
    chrome.runtime.id.length === 0 ||
    typeof chrome.runtime.getURL !== 'function'
  ) {
    return false;
  }

  const expectedBackgroundUrl = chrome.runtime.getURL(STOCKFISH_BACKGROUND_SCRIPT);
  if (
    typeof expectedBackgroundUrl !== 'string' ||
    !expectedBackgroundUrl.startsWith(`chrome-extension://${chrome.runtime.id}/`)
  ) {
    return false;
  }

  if (!sender || typeof sender !== 'object' || Array.isArray(sender)) {
    return false;
  }
  if (sender.tab !== undefined || sender.frameId !== undefined) {
    return false;
  }
  if (typeof sender.id !== 'string' || sender.id !== chrome.runtime.id) {
    return false;
  }
  if (typeof sender.url !== 'string' || sender.url !== expectedBackgroundUrl) {
    return false;
  }
  return true;
}

// -----------------------------------------------------------------------------
// Initialize / Restart — Try Worker, fall back to Module
// -----------------------------------------------------------------------------

function initEngine() {
  if (stockfishWorker || engineModule || isInitializing) return;
  isInitializing = true;
  isEngineReady = false;
  workerResponded = false;

  try {
    const jsUrl  = chrome.runtime.getURL('engine/stockfish-18-lite-single.js');
    const wasmUrl = chrome.runtime.getURL('engine/stockfish-18-lite-single.wasm');
    const workerUrl = `${jsUrl}#${wasmUrl},worker`;

    console.log('[Chessio] Creating Stockfish worker...');
    stockfishWorker = new Worker(workerUrl);

    stockfishWorker.onmessage = (event) => {
      workerResponded = true;
      handleEngineOutput(String(event.data));
    };

    stockfishWorker.onerror = (error) => {
      console.error('[Chessio] Worker error:', error.message);
      if (!workerResponded) {
        console.log('[Chessio] Worker failed, switching to module mode...');
        cleanupWorker();
        isInitializing = false;
        initModuleMode();
      } else {
        const failedTabId = activeSearch ? activeSearch.tabId : null;
        isSearching = false;
        activeSearch = null;
        safeSendMessage({
          type: 'ENGINE_ERROR',
          tabId: failedTabId,
          data: { message: error.message || 'Stockfish worker error' },
        });
      }
    };

    stockfishWorker.postMessage('uci');

    clearTimeout(workerFallbackTimer);
    workerFallbackTimer = setTimeout(() => {
      if (!workerResponded && stockfishWorker) {
        console.warn('[Chessio] Worker timeout. Falling back to module...');
        cleanupWorker();
        isInitializing = false;
        initModuleMode();
      }
    }, 8000);
  } catch (err) {
    console.error('[Chessio] Worker creation failed:', err);
    isInitializing = false;
    initModuleMode();
  }
}

function cleanupWorker() {
  clearTimeout(workerFallbackTimer);
  if (stockfishWorker) {
    try { stockfishWorker.terminate(); } catch (_) {}
    stockfishWorker = null;
  }
}

function restartEngine(tabId = null) {
  console.log('[Chessio] Restarting Stockfish engine...');
  cleanupWorker();
  engineModule = null;
  isEngineReady = false;
  isInitializing = false;
  isSearching = false;
  stopSentForCurrent = false;
  activeSearch = null;
  terminalInfoScore = null;
  pvLines = {};
  pvLinesByDepth = {};
  pendingCommands = [];
  moduleCommandQueue = [];
  moduleCommandRunning = false;
  currentMultiPV = 3;
  currentHashMB = 16;

  initEngine();
  if (tabId !== null) {
    // Keep searchQueue intact if any; engine will drain once ready
  }
}

// -----------------------------------------------------------------------------
// Module Mode — Load engine via <script> tag
// -----------------------------------------------------------------------------

function initModuleMode() {
  if (engineModule || isInitializing) return;
  isInitializing = true;
  engineModule = 'initializing';

  const scriptEl = document.getElementById('stockfish-engine');
  if (!scriptEl || typeof scriptEl._exports !== 'function') {
    console.error('[Chessio] Stockfish module not found!');
    engineModule = null;
    isInitializing = false;
    safeSendMessage({
      type: 'ENGINE_ERROR',
      tabId: activeSearch ? activeSearch.tabId : null,
      data: { message: 'Stockfish module unavailable' },
    });
    return;
  }

  const wasmUrl = chrome.runtime.getURL('engine/stockfish-18-lite-single.wasm');
  console.log('[Chessio] Module mode: starting...');

  const config = {
    locateFile: (path) => (path.indexOf('.wasm') !== -1 && path.indexOf('.wasm.map') === -1) ? wasmUrl : path,
    listener: (line) => handleEngineOutput(line),
    print: (line) => handleEngineOutput(line),
    printErr: (line) => console.warn('[Chessio] stderr:', line),
  };

  scriptEl._exports(config).then((module) => {
    engineModule = module || config;
    console.log('[Chessio] Module mode: WASM ready, ccall:', typeof engineModule.ccall);
    setTimeout(() => enqueueModuleCommand('uci'), 10);
  }).catch((err) => {
    console.error('[Chessio] Module init failed:', err);
    engineModule = null;
    isInitializing = false;
    safeSendMessage({
      type: 'ENGINE_ERROR',
      tabId: activeSearch ? activeSearch.tabId : null,
      data: { message: err?.message || 'WASM init failed' },
    });
  });
}

// -----------------------------------------------------------------------------
// Module Mode — Serial Command Queue
// -----------------------------------------------------------------------------

function enqueueModuleCommand(command) {
  moduleCommandQueue.push(command);
  processModuleQueue();
}

function processModuleQueue() {
  if (moduleCommandRunning || moduleCommandQueue.length === 0) return;
  if (!engineModule || engineModule === 'initializing') return;
  if (typeof engineModule.ccall !== 'function') return;

  moduleCommandRunning = true;
  const command = moduleCommandQueue.shift();

  const isGoCommand = /^go\b/.test(command.trim());

  try {
    const result = engineModule.ccall(
      'command', null, ['string'], [command],
      { async: isGoCommand }
    );

    if (isGoCommand && result && typeof result.then === 'function') {
      result.then(() => {
        moduleCommandRunning = false;
        processModuleQueue();
      }).catch((err) => {
        console.error('[Chessio] go command error:', err);
        moduleCommandRunning = false;
        processModuleQueue();
      });
    } else {
      moduleCommandRunning = false;
      setTimeout(() => processModuleQueue(), 0);
    }
  } catch (err) {
    console.error('[Chessio] ccall error:', err);
    moduleCommandRunning = false;
    setTimeout(() => processModuleQueue(), 0);
  }
}

// -----------------------------------------------------------------------------
// Send Commands (routes to Worker or Module queue)
// -----------------------------------------------------------------------------

function sendToEngine(command) {
  if (stockfishWorker) {
    stockfishWorker.postMessage(command);
    return;
  }

  if (engineModule && engineModule !== 'initializing') {
    enqueueModuleCommand(command);
    return;
  }

  pendingCommands.push(command);
}

// -----------------------------------------------------------------------------
// Evaluation Normalization (White-positive convention)
// -----------------------------------------------------------------------------
// Confirmed empirically with Stockfish 18 Lite WASM:
//   - UCI `score cp` and `score mate` are reported from the SIDE TO MOVE's POV.
//   - Converting to White-positive (+ = White ahead, - = Black ahead) means
//     negating score.value when FEN active turn is 'b'.

function normalizeScoreToWhite(score, fen) {
  if (!score || typeof score.value !== 'number') return score;
  const turn = fen && fen.trim().split(/\s+/)[1] === 'b' ? 'b' : 'w';
  if (score.type === 'mate' && score.value === 0) {
    // UCI `score mate 0` means the side to move has no legal escape (checkmated)
    return {
      type: 'mate',
      value: 0,
      winner: turn === 'b' ? 'white' : 'black',
    };
  }
  if (turn === 'b') {
    return { type: score.type, value: -score.value };
  }
  return { type: score.type, value: score.value };
}

// -----------------------------------------------------------------------------
// Parse Stockfish UCI Output
// -----------------------------------------------------------------------------

function handleEngineOutput(line) {
  if (typeof line !== 'string') line = String(line);

  if (line === 'uciok') {
    setTimeout(() => {
      sendToEngine(`setoption name MultiPV value ${currentMultiPV}`);
      sendToEngine(`setoption name Hash value ${currentHashMB}`);
      sendToEngine('setoption name Threads value 1');
      sendToEngine('isready');
    }, 0);
    return;
  }

  if (line === 'readyok') {
    isEngineReady = true;
    isInitializing = false;
    console.log('[Chessio] Engine ready!');
    safeSendMessage({ type: 'ENGINE_READY', tabId: null });

    if (pendingCommands.length > 0) {
      setTimeout(() => {
        const cmds = pendingCommands.slice();
        pendingCommands = [];
        for (const cmd of cmds) sendToEngine(cmd);
      }, 0);
    }

    // Drain first queued search if any arrived during initialization
    if (!isSearching && searchQueue.length > 0) {
      const next = searchQueue.shift();
      startSearch(next);
    }
    return;
  }

  if (line.startsWith('info depth')) {
    if (!activeSearch || stopSentForCurrent) return;
    const parsed = parseInfoLine(line);
    if (parsed && parsed.isTerminalInfo && parsed.score) {
      terminalInfoScore = normalizeScoreToWhite(parsed.score, activeSearch.fen);
      return;
    }
    if (parsed && parsed.pv && parsed.pv.length) {
      const mpv = parsed.multipv || 1;
      pvLines[mpv] = parsed;
      if (activeSearch.completeFirst && parsed.depth > 0) {
        if (!pvLinesByDepth[parsed.depth]) pvLinesByDepth[parsed.depth] = {};
        pvLinesByDepth[parsed.depth][mpv] = parsed;
      }
      if (mpv === 1) {
        const normScore = normalizeScoreToWhite(parsed.score, activeSearch.fen);
        safeSendMessage({
          type: 'ENGINE_PROGRESS',
          tabId: activeSearch.tabId,
          data: {
            depth: parsed.depth,
            score: normScore,
            pv: parsed.pv,
            fen: activeSearch.fen,
            requestId: activeSearch.requestId,
          },
        });
      }
    }
    return;
  }

  if (line.startsWith('bestmove')) {
    const bestMove = line.split(' ')[1];
    isSearching = false;
    const wasAborted = stopSentForCurrent || !activeSearch;
    const savedTerminal = terminalInfoScore;
    terminalInfoScore = null;
    stopSentForCurrent = false;

    if (wasAborted) {
      // Discard aborted/cancelled bestmove and start next queued search if any
      activeSearch = null;
      pvLines = {};
      pvLinesByDepth = {};
      if (searchQueue.length > 0) {
        const next = searchQueue.shift();
        startSearch(next);
      }
      return;
    }

    const finished = activeSearch;
    activeSearch = null;
    const maxLines = finished.multiPV || 3;

    if (finished.completeFirst) {
      const expectedMin = finished.expectedMultiPV != null
        ? Math.min(maxLines, Math.max(1, finished.expectedMultiPV))
        : maxLines;
      const mergedByDepth = mergeDepthMaps(finished.prevByDepth, pvLinesByDepth);
      const sel = selectCompleteIteration(mergedByDepth, expectedMin, maxLines, finished.fen);

      const sameTabQueued = searchQueue.some((item) => item.tabId === finished.tabId);
      if (
        !sel.isComplete &&
        !finished._rescueTried &&
        !sameTabQueued &&
        bestMove &&
        bestMove !== '(none)' &&
        expectedMin > 1 &&
        finished.rescueDepth > 0
      ) {
        // Bounded adaptive rescue (at most once per request, never indefinite wait)
        const rescueReq = {
          ...finished,
          depth: Math.min(finished.depth || 14, finished.rescueDepth || 12),
          movetimeMs: finished.rescueMovetimeMs || 900,
          _rescueTried: true,
          prevByDepth: mergedByDepth,
        };
        pvLines = {};
        pvLinesByDepth = {};
        startSearch(rescueReq);
        return;
      }

      const result = {
        bestMove: sel.lines[0] && sel.lines[0].pv ? sel.lines[0].pv[0] : bestMove,
        fen: finished.fen,
        requestId: finished.requestId,
        multiPV: maxLines,
        completeFirst: true,
        isCompleteMultiPV: sel.isComplete,
        expectedMultiPV: expectedMin,
        selectedIterationDepth: sel.selectedDepth,
        droppedPartialDepth: sel.droppedPartialDepth,
        rescueUsed: Boolean(finished._rescueTried),
        lines: sel.lines,
      };

      if ((!bestMove || bestMove === '(none)') && result.lines.length === 0 && savedTerminal) {
        result.lines.push({
          rank: 1,
          score: savedTerminal,
          pv: [],
          depth: 0,
        });
      } else if (bestMove && bestMove !== '(none)' && result.lines.length === 0) {
        result.lines.push({
          rank: 1,
          score: { type: 'cp', value: 0 },
          pv: [bestMove],
          depth: 0,
        });
      } else if (bestMove && bestMove !== '(none)' && result.lines.length > 0 && !sel.isComplete) {
        // Only reorder within single iteration when partial; never mix foreign depth into a complete iteration
        const idx = result.lines.findIndex((l) => l.pv && l.pv[0] === bestMove);
        if (idx > 0) {
          const [chosen] = result.lines.splice(idx, 1);
          result.lines.unshift(chosen);
          result.lines.forEach((l, i) => { l.rank = i + 1; });
        }
      }

      safeSendMessage({ type: 'ENGINE_RESULT', tabId: finished.tabId, data: result });
      pvLines = {};
      pvLinesByDepth = {};

      if (searchQueue.length > 0) {
        const next = searchQueue.shift();
        startSearch(next);
      }
      return;
    }

    const result = {
      bestMove,
      fen: finished.fen,
      requestId: finished.requestId,
      multiPV: maxLines,
      lines: [],
    };

    for (let i = 1; i <= maxLines; i++) {
      if (pvLines[i]) {
        result.lines.push({
          rank: i,
          score: normalizeScoreToWhite(pvLines[i].score, finished.fen),
          pv: pvLines[i].pv,
          depth: pvLines[i].depth,
        });
      }
    }

    if ((!bestMove || bestMove === '(none)') && result.lines.length === 0 && savedTerminal) {
      result.lines.push({
        rank: 1,
        score: savedTerminal,
        pv: [],
        depth: 0,
      });
    }

    if (bestMove && bestMove !== '(none)') {
      const idx = result.lines.findIndex((l) => l.pv && l.pv[0] === bestMove);
      if (idx > 0) {
        const [chosen] = result.lines.splice(idx, 1);
        result.lines.unshift(chosen);
      } else if (idx === -1) {
        result.lines.unshift({
          rank: 1,
          score: (result.lines[0] && result.lines[0].score) || { type: 'cp', value: 0 },
          pv: [bestMove],
          depth: (result.lines[0] && result.lines[0].depth) || 0,
        });
      }
      if (result.lines.length > maxLines) result.lines.length = maxLines;
      result.lines.forEach((l, i) => { l.rank = i + 1; });
    }

    safeSendMessage({ type: 'ENGINE_RESULT', tabId: finished.tabId, data: result });
    pvLines = {};
    pvLinesByDepth = {};

    // Start next queued tab search if waiting
    if (searchQueue.length > 0) {
      const next = searchQueue.shift();
      startSearch(next);
    }
    return;
  }
}

// -----------------------------------------------------------------------------
// Complete-Iteration Selector (Human Mode Phase 2.1 Timeout Resilience)
// -----------------------------------------------------------------------------

function mergeDepthMaps(prevMap, nextMap) {
  const out = {};
  for (const src of [prevMap, nextMap]) {
    if (!src || typeof src !== 'object') continue;
    for (const dKey of Object.keys(src)) {
      const d = Number(dKey);
      if (!Number.isFinite(d) || d <= 0) continue;
      if (!out[d]) out[d] = {};
      const slotMap = src[dKey];
      for (const mpvKey of Object.keys(slotMap)) {
        out[d][mpvKey] = slotMap[mpvKey];
      }
    }
  }
  return out;
}

function buildIterationLines(slotMap, maxLines, fen) {
  const out = [];
  const seenUci = new Set();
  const keys = Object.keys(slotMap || {}).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  for (const k of keys) {
    const entry = slotMap[k];
    const uci = entry && Array.isArray(entry.pv) && entry.pv[0] ? String(entry.pv[0]).trim().toLowerCase() : null;
    if (!uci || seenUci.has(uci)) continue;
    seenUci.add(uci);
    out.push({
      rank: out.length + 1,
      score: normalizeScoreToWhite(entry.score, fen),
      pv: entry.pv,
      depth: entry.depth,
    });
    if (out.length >= maxLines) break;
  }
  return out;
}

function selectCompleteIteration(byDepth, expectedMin, maxLines, fen) {
  const depthsDesc = Object.keys(byDepth || {}).map(Number).filter((d) => Number.isFinite(d) && d > 0).sort((a, b) => b - a);
  const maxSeenDepth = depthsDesc.length ? depthsDesc[0] : 0;

  for (const d of depthsDesc) {
    const lines = buildIterationLines(byDepth[d], maxLines, fen);
    if (lines.length >= expectedMin) {
      return {
        isComplete: true,
        selectedDepth: d,
        droppedPartialDepth: d < maxSeenDepth ? maxSeenDepth : null,
        lines,
      };
    }
  }

  // Fallback if no single depth completed expectedMin: pick deepest iteration with max distinct lines (never mixing depths)
  let bestDepth = 0;
  let bestLines = [];
  for (const d of depthsDesc) {
    const lines = buildIterationLines(byDepth[d], maxLines, fen);
    if (lines.length > bestLines.length) {
      bestDepth = d;
      bestLines = lines;
    }
  }

  return {
    isComplete: bestLines.length >= expectedMin && expectedMin > 0 && bestLines.length > 0,
    selectedDepth: bestDepth,
    droppedPartialDepth: bestDepth > 0 && bestDepth < maxSeenDepth ? maxSeenDepth : null,
    lines: bestLines,
  };
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function safeSendMessage(msg) {
  try {
    chrome.runtime.sendMessage(msg, () => { void chrome.runtime.lastError; });
  } catch (_) {}
}

// -----------------------------------------------------------------------------
// Engine Strength (Skill Level) & Search Time Bounds
// -----------------------------------------------------------------------------
// Uses Stockfish Skill Level (0..20) + bounded depth/movetime (never UCI_LimitStrength,
// which forces single-PV and can stall bestmove in this lite-single WASM build).

function eloToSkill(elo) {
  if (!elo || elo >= 3190) return 20;
  if (elo >= 2800) return 19;
  if (elo >= 2400) return 17;
  if (elo >= 2000) return 14;
  if (elo >= 1600) return 11;
  if (elo >= 1320) return 8;
  if (elo >= 1000) return 5;
  if (elo >= 800)  return 3;
  if (elo >= 600)  return 2;
  if (elo >= 400)  return 1;
  return 0;
}

function strengthCommands(elo) {
  return [
    'setoption name UCI_LimitStrength value false',
    'setoption name Skill Level value ' + eloToSkill(elo),
  ];
}

function effectiveDepth(elo, depth) {
  const d = depth || 18;
  if (elo && elo < 1320) return Math.min(d, 8);
  if (elo && elo < 2000) return Math.min(d, 12);
  return d;
}

function searchTime(elo, depth) {
  if (elo && elo < 1600) return 700;
  if (elo && elo < 2400) return 1200;
  const d = depth || 18;
  if (d <= 18) return 2000;
  return 2000 + (d - 18) * 1500;
}

function parseInfoLine(line) {
  const tokens = line.split(' ');
  const result = {};
  let i = 0;
  while (i < tokens.length) {
    switch (tokens[i]) {
      case 'depth':    result.depth = parseInt(tokens[++i], 10); break;
      case 'seldepth': result.seldepth = parseInt(tokens[++i], 10); break;
      case 'multipv':  result.multipv = parseInt(tokens[++i], 10); break;
      case 'score':
        i++;
        if (tokens[i] === 'cp') result.score = { type: 'cp', value: parseInt(tokens[++i], 10) };
        else if (tokens[i] === 'mate') result.score = { type: 'mate', value: parseInt(tokens[++i], 10) };
        break;
      case 'nodes': result.nodes = parseInt(tokens[++i], 10); break;
      case 'nps':   result.nps = parseInt(tokens[++i], 10); break;
      case 'time':  result.time = parseInt(tokens[++i], 10); break;
      case 'pv':    result.pv = tokens.slice(i + 1); i = tokens.length; break;
    }
    i++;
  }
  if (result.depth === 0 && result.score && (!result.pv || result.pv.length === 0)) {
    return { depth: 0, score: result.score, pv: [], isTerminalInfo: true };
  }
  return (result.depth && result.pv && result.pv.length > 0) ? result : null;
}

// -----------------------------------------------------------------------------
// Search Lifecycle & Multi-Tab Queueing
// -----------------------------------------------------------------------------

function enqueueSearch(req) {
  // Replace any older queued request for the SAME tabId so rapid moves never pile up
  searchQueue = searchQueue.filter((item) => item.tabId !== req.tabId);
  searchQueue.push(req);
}

function startSearch(req) {
  if (!isEngineReady) {
    enqueueSearch(req);
    return;
  }

  activeSearch = req;
  isSearching = true;
  stopSentForCurrent = false;
  terminalInfoScore = null;
  pvLines = {};
  pvLinesByDepth = {};

  const targetMPV = Math.max(1, Math.min(5, req.multiPV || 3));
  if (targetMPV !== currentMultiPV) {
    currentMultiPV = targetMPV;
    sendToEngine(`setoption name MultiPV value ${currentMultiPV}`);
  }

  const targetHash = [16, 32, 64].includes(req.hashMB) ? req.hashMB : 16;
  if (targetHash !== currentHashMB) {
    currentHashMB = targetHash;
    sendToEngine(`setoption name Hash value ${currentHashMB}`);
  }

  const strengthCmds = strengthCommands(req.elo);
  const goDepth = effectiveDepth(req.elo, req.depth);
  const goMovetime = req.movetimeMs
    ? Math.max(250, Math.min(20000, Math.round(req.movetimeMs)))
    : searchTime(req.elo, goDepth);
  const goCmd = `go depth ${goDepth} movetime ${goMovetime}`;

  strengthCmds.forEach((c) => sendToEngine(c));
  sendToEngine(`position fen ${req.fen}`);
  sendToEngine(goCmd);
}

// -----------------------------------------------------------------------------
// Message Listener
// -----------------------------------------------------------------------------

function handleStockfishRuntimeMessage(message, sender, sendResponse) {
  if (
    !message ||
    typeof message !== 'object' ||
    typeof message.type !== 'string' ||
    !STOCKFISH_HANDLED_TYPES.has(message.type)
  ) {
    return false;
  }
  if (!isTrustedBackgroundSender(sender)) {
    return false;
  }

  if (message.type === 'PING_ENGINE') {
    if (!stockfishWorker && !engineModule && !isInitializing) initEngine();
    if (isEngineReady) {
      safeSendMessage({ type: 'ENGINE_READY', tabId: message.tabId ?? null });
    }
    sendResponse({ ready: isEngineReady });
    return true;
  }

  if (message.type === 'ANALYZE_FEN') {
    const req = {
      fen: message.fen,
      depth: message.depth || 18,
      elo: message.elo,
      multiPV: message.multiPV || 3,
      hashMB: message.hashMB || 16,
      movetimeMs: typeof message.movetimeMs === 'number' ? message.movetimeMs : null,
      completeFirst: Boolean(message.completeFirst),
      expectedMultiPV: typeof message.expectedMultiPV === 'number' ? message.expectedMultiPV : null,
      rescueDepth: typeof message.rescueDepth === 'number' ? message.rescueDepth : null,
      rescueMovetimeMs: typeof message.rescueMovetimeMs === 'number' ? message.rescueMovetimeMs : null,
      tabId: message.tabId ?? null,
      requestId: message.requestId ?? null,
    };

    if (!stockfishWorker && !engineModule && !isInitializing) initEngine();

    if (!isEngineReady) {
      enqueueSearch(req);
    } else if (isSearching) {
      enqueueSearch(req);
      // Preempt immediately when the active search belongs to the same tab
      if (activeSearch && activeSearch.tabId === req.tabId && !stopSentForCurrent) {
        stopSentForCurrent = true;
        sendToEngine('stop');
      }
    } else {
      startSearch(req);
    }

    sendResponse({ status: 'analysis_started' });
    return true;
  }

  if (message.type === 'STOP_ENGINE') {
    const reqTab = message.tabId ?? null;
    searchQueue = searchQueue.filter((item) => item.tabId !== reqTab);
    if (isSearching && activeSearch && (reqTab === null || activeSearch.tabId === reqTab)) {
      activeSearch = null;
      if (!stopSentForCurrent) {
        stopSentForCurrent = true;
        sendToEngine('stop');
      }
    }
    sendResponse({ status: 'stopped' });
    return true;
  }

  if (message.type === 'TAB_CLOSED') {
    const closedTab = message.tabId;
    searchQueue = searchQueue.filter((item) => item.tabId !== closedTab);
    if (isSearching && activeSearch && activeSearch.tabId === closedTab) {
      activeSearch = null;
      if (!stopSentForCurrent) {
        stopSentForCurrent = true;
        sendToEngine('stop');
      }
    }
    return false;
  }

  if (message.type === 'RESTART_ENGINE') {
    restartEngine(message.tabId ?? null);
    sendResponse({ status: 'restarting' });
    return true;
  }

  return false;
}

chrome.runtime.onMessage.addListener(handleStockfishRuntimeMessage);

// -----------------------------------------------------------------------------
// Auto-initialize
// -----------------------------------------------------------------------------
setTimeout(() => {
  initEngine();
  console.log('[Chessio] Offscreen document loaded.');
}, 100);
