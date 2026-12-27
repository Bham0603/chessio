// =============================================================================
// tests/neural-runtime/harness.js — M11.3.2 Isolated Runtime Verification
// =============================================================================
// Validates all 20 Neural Runtime / Offscreen Controller behaviors plus
// latency, queue-wait, restart, and memory benchmarks using production copies.
// Zero Stockfish files are loaded by this harness.
// =============================================================================

(function (global) {
  'use strict';

  const APPROVED_HASH = '81c051674b444388db089171e69f8493bca0e793f8758e9c701fd65e6ef9c8f9';
  const PROD_WORKER_URL = '/engine/neural/neural-worker.js';
  const PROD_MODEL_URL = '/engine/neural/chessio_nnue_256_qat_i8.bin';
  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const KIWIPETE_FEN = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1';

  const DEFAULT_BENCH_FENS = [
    'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3',
    'r2q1rk1/ppp2ppp/2n1bn2/3pp3/4P3/1NN1BP2/PPPQ2PP/R3KB1R w KQ - 0 9',
    'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1',
    '8/5pk1/6p1/3P3p/2R5/4P2P/5PP1/3r2K1 w - - 0 38',
    '1R4k1/3q1pp1/6n1/b2p2Pp/2pP2b1/p1P5/P1BQrPPB/5NK1 b - - 0 1',
    'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4',
    '4r1k1/5ppp/8/4Q3/8/8/5PPP/4R1K1 w - - 0 1',
    'r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/2NP1N2/PPP1QPPP/R4RK1 w - - 0 10',
    '2r2rk1/1bqnbppp/p2ppn2/1p4B1/3NP3/1BN2Q2/PPP2PPP/R4RK1 b - - 0 12',
  ];

  const logEl = typeof document !== 'undefined' ? document.getElementById('harness-log') : null;

  function logLine(text) {
    if (logEl) {
      logEl.textContent += (logEl.textContent ? '\n' : '') + text;
    }
  }

  function assert(cond, message) {
    if (!cond) throw new Error(message || 'Assertion failed');
  }

  function percentile(sorted, p) {
    if (!sorted.length) return 0;
    const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
    return Math.round(sorted[idx] * 1000) / 1000;
  }

  function makeBenchList(sampleFens) {
    const base = Array.isArray(sampleFens) && sampleFens.length ? sampleFens : DEFAULT_BENCH_FENS;
    const out = [];
    while (out.length < 30) {
      out.push(base[out.length % base.length]);
    }
    return out;
  }

  async function runProductionHarness(sampleFens = null) {
    if (logEl) logEl.textContent = '';

    const api = global.__chessio && global.__chessio.neuralOffscreen;
    assert(api && typeof api.createNeuralOffscreenController === 'function', 'offscreen-neural.js API missing');

    // Verify default production constants inside offscreen-neural.js match audit contract
    assert(api.DEFAULT_MODEL_URL === 'engine/neural/chessio_nnue_256_qat_i8.bin', `Unexpected DEFAULT_MODEL_URL: ${api.DEFAULT_MODEL_URL}`);
    assert(api.DEFAULT_WORKER_URL === 'engine/neural/neural-worker.js', `Unexpected DEFAULT_WORKER_URL: ${api.DEFAULT_WORKER_URL}`);
    assert(api.APPROVED_MODEL_HASH === APPROVED_HASH, `Unexpected APPROVED_MODEL_HASH: ${api.APPROVED_MODEL_HASH}`);

    const checks = [];
    const pass = (id, name, detail) => {
      checks.push({ id, name, passed: true, detail });
      logLine(`[PASS #${id}] ${name}`);
    };

    const heapBefore = global.performance && global.performance.memory
      ? global.performance.memory.usedJSHeapSize
      : null;

    // -------------------------------------------------------------------------
    // Controller for lazy PING + isolation + error verification
    // -------------------------------------------------------------------------
    const HARNESS_EXT_ID =
      (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id)
        ? chrome.runtime.id
        : 'chessioharnessverifiedext0000000';
    const VERIFIED_BG_URL =
      (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function')
        ? chrome.runtime.getURL('background.js')
        : `chrome-extension://${HARNESS_EXT_ID}/background.js`;
    const VERIFIED_BG_SENDER = {
      id: HARNESS_EXT_ID,
      url: VERIFIED_BG_URL,
    };

    const ctrl = api.createNeuralOffscreenController({
      workerUrl: PROD_WORKER_URL,
      modelUrl: PROD_MODEL_URL,
      expectedHash: APPROVED_HASH,
      expectedSenderId: HARNESS_EXT_ID,
      expectedBackgroundUrl: VERIFIED_BG_URL,
      emitChromeRuntime: false,
    });

    const events = [];
    ctrl.onEvent((ev) => events.push(ev));

    // Confirm true lazy behavior at construction
    assert(ctrl.isReady() === false && ctrl.getStatus().workerAlive === false && ctrl.getStatus().workerSpawnCount === 0,
      'Controller spawned Worker eagerly before PING_NEURAL/INIT_NEURAL');

    // Confirm empty sender and tab sender are strictly rejected before Worker spawn
    let untrustedAcked = false;
    assert(ctrl.handleRuntimeMessage({ type: 'PING_NEURAL', tabId: 10, requestId: 'empty-sender' }, {}, () => { untrustedAcked = true; }) === false);
    assert(ctrl.handleRuntimeMessage({ type: 'PING_NEURAL', tabId: 10, requestId: 'tab-sender' }, { id: HARNESS_EXT_ID, url: VERIFIED_BG_URL, tab: { id: 10 } }, () => { untrustedAcked = true; }) === false);
    assert(untrustedAcked === false && ctrl.getStatus().workerSpawnCount === 0 && events.length === 0,
      'Untrusted sender must not spawn Worker or call sendResponse');

    // Test 19: Stockfish & unknown message isolation (returns false, zero workers spawned)
    let sfHandled = true;
    const sfIgnoredTypes = ['PING_ENGINE', 'ANALYZE_FEN', 'STOP_ENGINE', 'RESTART_ENGINE', 'UNKNOWN_FOO'];
    for (const t of sfIgnoredTypes) {
      const ret = ctrl.handleRuntimeMessage({ type: t, tabId: 77 }, VERIFIED_BG_SENDER, () => {});
      assert(ret === false, `Controller consumed non-Neural message ${t}`);
    }
    assert(ctrl.getStatus().workerSpawnCount === 0 && events.length === 0,
      'Stockfish messages mutated neural state');
    sfHandled = false;
    pass(19, 'Stockfish message isolation verified', { ignoredTypes: sfIgnoredTypes, listenerReturnedFalse: !sfHandled });

    // Pre-init ANALYZE_NEURAL fails cleanly
    let preErr = null;
    try {
      await ctrl.analyze({ tabId: 1, requestId: 'pre-analyze', fen: START_FEN });
    } catch (e) {
      preErr = e;
    }
    assert(preErr && preErr.code === 'NOT_INITIALIZED', `Expected NOT_INITIALIZED, got ${preErr?.code}`);
    assert(events.some((e) => e.type === 'NEURAL_ERROR' && e.requestId === 'pre-analyze'), 'Missing pre-init NEURAL_ERROR event');

    // Pre-init passive ping does NOT auto-init unless PING_NEURAL / initIfIdle
    const passivePing = await ctrl.ping({ tabId: 1, initIfIdle: false });
    assert(passivePing.ready === false && passivePing.workerAlive === false && ctrl.getStatus().workerSpawnCount === 0);

    // Tests 1, 2, 3, 4, 5: Lazy initialization triggered by PING_NEURAL runtime message path
    events.length = 0;
    const pingAck = await new Promise((resolve) => {
      ctrl.handleRuntimeMessage({ type: 'PING_NEURAL', tabId: 10, requestId: 'ping-lazy-1' }, VERIFIED_BG_SENDER, resolve);
    });
    assert(pingAck && pingAck.source === 'chessio-neural', 'PING_NEURAL ack missing');

    // Wait for NEURAL_READY emitted via lazy PING_NEURAL
    const readyEvent = await new Promise((resolve, reject) => {
      const t0 = Date.now();
      const poll = () => {
        const hit = events.find((e) => e.type === 'NEURAL_READY' && e.requestId === 'ping-lazy-1');
        if (hit) return resolve(hit);
        const errHit = events.find((e) => e.type === 'NEURAL_ERROR' && e.requestId === 'ping-lazy-1');
        if (errHit) return reject(new Error(errHit.data?.error || 'Lazy init failed'));
        if (Date.now() - t0 > 15000) return reject(new Error('Timeout waiting for PING_NEURAL lazy init'));
        setTimeout(poll, 10);
      };
      poll();
    });

    assert(readyEvent.data.modelHash === APPROVED_HASH, 'SHA-256 mismatch in NEURAL_READY');
    assert(readyEvent.data.modelVersion === 'CHNN-v1-L256-H32x32-i8', `Bad version: ${readyEvent.data.modelVersion}`);
    assert(readyEvent.data.l1 === 256 && readyEvent.data.numFeat === 20484, 'Unexpected model dimensions');
    assert(ctrl.isReady() === true && ctrl.getStatus().workerSpawnCount === 1, 'Worker not ready or spawned multiple times');

    pass(1, 'Neural Worker startup verified in browser', { workerStartupMs: readyEvent.data.workerStartupMs });
    pass(2, 'Model binary loaded & parsed cleanly', { initMs: readyEvent.data.initMs, totalInitMs: readyEvent.data.totalInitMs });
    pass(3, 'Approved model SHA-256 verified', { modelHash: readyEvent.data.modelHash });
    pass(4, 'Worker readiness state verified', { ready: ctrl.isReady(), workerSpawnCount: ctrl.getStatus().workerSpawnCount });
    pass(5, 'PING_NEURAL lazy init & warm ping verified', { lazyRequestId: 'ping-lazy-1' });

    // Warm PING_NEURAL
    const warmPing = await ctrl.ping({ tabId: 10, requestId: 'ping-warm-2' });
    assert(warmPing.pong === true && warmPing.ready === true && warmPing.workerAlive === true, 'Warm ping failed');

    // Test 16: Repeated concurrent & sequential init() without duplicate Workers
    const [rDup1, rDup2, rDup3] = await Promise.all([
      ctrl.init({ tabId: 10, requestId: 'dup-1' }),
      ctrl.init({ tabId: 10, requestId: 'dup-2' }),
      ctrl.init({ tabId: 20, requestId: 'dup-3' }),
    ]);
    assert(rDup1.cachedReady && rDup2.cachedReady && rDup3.cachedReady, 'Expected cachedReady on repeated init');
    assert(ctrl.getStatus().workerSpawnCount === 1, `Duplicate Workers spawned: ${ctrl.getStatus().workerSpawnCount}`);
    pass(16, 'Repeated initialization reused single Worker (no duplicates)', {
      workerSpawnCount: ctrl.getStatus().workerSpawnCount,
    });

    // Tests 6, 8, 9: Valid FEN analysis + Result Contract + WDL normalization + STM sign check
    const whiteTurnFen = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
    const whiteRes = await ctrl.analyze({
      tabId: 10,
      requestId: 'valid-w-1',
      fen: whiteTurnFen,
      searchDepth: 1,
      quiescenceDepth: 2,
      multiPV: 5,
    });
    assert(whiteRes.type === 'NEURAL_RESULT' && whiteRes.requestId === 'valid-w-1' && whiteRes.tabId === 10);
    assert(whiteRes.source === 'chessio-neural', 'Missing source: chessio-neural');
    assert(whiteRes.modelHash === APPROVED_HASH && whiteRes.modelVersion === 'CHNN-v1-L256-H32x32-i8');
    assert(whiteRes.bestMove && whiteRes.rankedMoves.length === 5 && whiteRes.bestMove === whiteRes.rankedMoves[0].uci);
    assert(Number.isFinite(whiteRes.evaluationCp) && Number.isFinite(whiteRes.staticEvalCp));
    assert(Array.isArray(whiteRes.principalVariation) && whiteRes.principalVariation.length >= 1);
    assert(whiteRes.nodes >= 1 && whiteRes.elapsedMs >= 0 && whiteRes.searchDepth === 1 && whiteRes.quiescenceDepth === 2);
    assert(whiteRes.terminal === false && whiteRes.terminalReason === null && whiteRes.aborted === false);

    const wdlSum = whiteRes.wdl.win + whiteRes.wdl.draw + whiteRes.wdl.loss;
    const expectedWinProb = whiteRes.wdl.win + 0.5 * whiteRes.wdl.draw;
    assert(Math.abs(wdlSum - 1.0) < 1e-9, `WDL sum ${wdlSum} != 1`);
    assert(Math.abs(whiteRes.winProbability - expectedWinProb) < 1e-9, 'winProbability mismatch vs WDL');

    // Verify native side-to-move convention preserved (White clearly up a Queen -> Black POV evaluationCp MUST be negative!)
    const whiteUpQueenBlackToMove = '4k3/8/8/8/8/8/3Q4/4K3 b - - 0 1';
    const stmSignRes = await ctrl.analyze({ tabId: 10, requestId: 'stm-sign', fen: whiteUpQueenBlackToMove });
    assert(stmSignRes.evaluationCp < -400, `Expected negative STM score for Black down a Queen, got ${stmSignRes.evaluationCp}`);

    pass(6, 'Valid FEN analysis + native STM sign convention verified', {
      openingBest: whiteRes.bestMove,
      openingStmCp: Math.round(whiteRes.evaluationCp * 10) / 10,
      blackDownQueenStmCp: Math.round(stmSignRes.evaluationCp * 10) / 10,
    });
    pass(8, 'Full NEURAL_RESULT contract verified', { keys: Object.keys(whiteRes).length });
    pass(9, 'WDL softmax & winProbability normalization verified', { wdlSum, winProbability: whiteRes.winProbability });

    // Test 7: Invalid FEN rejection
    let badFenErr = null;
    try {
      await ctrl.analyze({ tabId: 10, requestId: 'bad-fen-1', fen: '8/8/8/8/8/8/8/8 w - - 0 1' });
    } catch (e) {
      badFenErr = e;
    }
    assert(badFenErr && /Invalid FEN/i.test(badFenErr.message), `Unexpected invalid FEN error: ${badFenErr?.message}`);
    pass(7, 'Invalid FEN rejected cleanly with requestId correlation', { error: badFenErr.message });

    // Test 10: Terminal position handling (checkmate + stalemate)
    const mateRes = await ctrl.analyze({ tabId: 10, requestId: 'term-mate', fen: '6k1/6Q1/6K1/8/8/8/8/8 b - - 0 1' });
    assert(mateRes.terminal === true && mateRes.terminalReason === 'checkmate' && mateRes.bestMove === null && mateRes.evaluationCp === -30000);
    const staleRes = await ctrl.analyze({ tabId: 10, requestId: 'term-stale', fen: '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1' });
    assert(staleRes.terminal === true && staleRes.terminalReason === 'stalemate' && staleRes.bestMove === null && staleRes.evaluationCp === 0);
    pass(10, 'Terminal checkmate & stalemate handled cleanly', {
      mateEvalCp: mateRes.evaluationCp,
      staleEvalCp: staleRes.evaluationCp,
    });

    // Test 11: STOP_NEURAL cancels target request without cancelling other tabs
    const heavyTabA = ctrl.analyze({
      tabId: 101,
      requestId: 'stop-tab101',
      fen: KIWIPETE_FEN,
      searchDepth: 2,
      quiescenceDepth: 2,
      nodeLimit: 80000,
    });
    const queuedTabB = ctrl.analyze({
      tabId: 202,
      requestId: 'keep-tab202',
      fen: START_FEN,
      searchDepth: 1,
      quiescenceDepth: 2,
    });
    const stopRes = await ctrl.stop({ tabId: 101, targetRequestId: 'stop-tab101' });
    const [resStoppedA, resKeptB] = await Promise.all([heavyTabA, queuedTabB]);
    assert(stopRes.stopped === true);
    assert(resStoppedA.aborted === true && resStoppedA.requestId === 'stop-tab101' && resStoppedA.tabId === 101);
    assert(resKeptB.aborted === false && resKeptB.requestId === 'keep-tab202' && resKeptB.tabId === 202 && resKeptB.bestMove);
    pass(11, 'STOP_NEURAL aborts only target tab without disrupting unrelated tab', {
      abortedTab101: resStoppedA.aborted,
      tab202Best: resKeptB.bestMove,
    });

    // Test 17: Multi-tab queue fairness & same-tab replacement
    const qA1 = ctrl.analyze({ tabId: 101, requestId: 'qA-active', fen: KIWIPETE_FEN, searchDepth: 2, quiescenceDepth: 2, nodeLimit: 60000 });
    const qB1 = ctrl.analyze({ tabId: 202, requestId: 'qB-wait', fen: START_FEN, searchDepth: 1, quiescenceDepth: 2 });
    const qB2 = ctrl.analyze({ tabId: 202, requestId: 'qB-replace', fen: whiteTurnFen, searchDepth: 1, quiescenceDepth: 2 });
    const [rA1, rB1, rB2] = await Promise.all([qA1, qB1, qB2]);
    assert(rA1.aborted === false && rA1.bestMove, 'Unrelated tab active search should NOT be preempted by Tab B');
    assert(rB1.aborted === true && rB1.abortReason === 'superseded', 'Tab B older queued search should supersede cleanly');
    assert(rB2.aborted === false && rB2.bestMove && rB2.queueWaitMs >= 0, 'Tab B replacement should execute cleanly with queueWaitMs');
    pass(17, 'Multi-tab FIFO queue preserves unrelated active tab & supersedes same-tab queued work', {
      tabAElapsedMs: rA1.elapsedMs,
      tabB2QueueWaitMs: rB2.queueWaitMs,
    });

    // Test 18: TAB_CLOSED cleanup (stops active closed tab while surviving tab finishes cleanly)
    const closedTabP = ctrl.analyze({
      tabId: 303,
      requestId: 'closed-303',
      fen: KIWIPETE_FEN,
      searchDepth: 2,
      quiescenceDepth: 2,
      nodeLimit: 80000,
    });
    const survivorTabP = ctrl.analyze({
      tabId: 404,
      requestId: 'survivor-404',
      fen: START_FEN,
      searchDepth: 1,
      quiescenceDepth: 2,
    });
    const closeHandledRet = ctrl.handleRuntimeMessage({ type: 'TAB_CLOSED', tabId: 303 }, VERIFIED_BG_SENDER, () => {});
    assert(closeHandledRet === false, 'TAB_CLOSED handler MUST return false so Stockfish also receives it');
    const [closedRes, survivorRes] = await Promise.all([closedTabP, survivorTabP]);
    assert(closedRes.aborted === true && closedRes.tabId === 303);
    assert(survivorRes.aborted === false && survivorRes.tabId === 404 && survivorRes.bestMove);
    pass(18, 'TAB_CLOSED aborts closed tab cleanly, returns false for Stockfish sharing, and drains survivor tab', {
      survivorBest: survivorRes.bestMove,
    });

    // Tests 12 & 13: RESTART_NEURAL (hard terminate + respawn) & post-restart recovery
    const prevSpawns = ctrl.getStatus().workerSpawnCount;
    const tRst0 = performance.now();
    const restartRes = await ctrl.restart({ tabId: 10, hard: true, requestId: 'restart-hard-1' });
    const restartDurationMs = Math.round((performance.now() - tRst0) * 100) / 100;
    assert(restartRes.ready === true && ctrl.getStatus().workerSpawnCount === prevSpawns + 1, 'Hard restart did not respawn Worker');
    const afterRestartRes = await ctrl.analyze({ tabId: 10, requestId: 'after-restart', fen: START_FEN });
    assert(afterRestartRes.bestMove && afterRestartRes.rankedMoves.length === 20);
    pass(12, 'Hard RESTART_NEURAL terminates & respawns Dedicated Worker', {
      restartDurationMs,
      workerSpawnCount: ctrl.getStatus().workerSpawnCount,
    });
    pass(13, 'Analysis recovers cleanly after Worker restart', { postRestartBest: afterRestartRes.bestMove });

    // Tests 14, 15, 20: Corrupt model & missing model isolated error controllers + Neural error isolation
    const corruptCtrl = api.createNeuralOffscreenController({
      workerUrl: PROD_WORKER_URL,
      modelUrl: '/tests/neural-runtime/__corrupt_model.bin',
      expectedHash: null,
      emitChromeRuntime: false,
    });
    let corruptErr = null;
    try {
      await corruptCtrl.init();
    } catch (e) {
      corruptErr = e;
    } finally {
      corruptCtrl.destroy();
    }
    assert(corruptErr && /magic|CRC32|small|mismatch/i.test(corruptErr.message), `Expected corrupt binary error, got ${corruptErr?.message}`);
    pass(14, 'Corrupted CHNN binary rejected cleanly', { error: corruptErr.message });

    const missingCtrl = api.createNeuralOffscreenController({
      workerUrl: PROD_WORKER_URL,
      modelUrl: '/engine/neural/DOES_NOT_EXIST_999.bin',
      emitChromeRuntime: false,
    });
    let missingErr = null;
    try {
      await missingCtrl.init();
    } catch (e) {
      missingErr = e;
    } finally {
      missingCtrl.destroy();
    }
    assert(missingErr && missingErr.code === 'MODEL_FETCH_FAILED', `Expected MODEL_FETCH_FAILED, got ${missingErr?.code}`);
    pass(15, 'Missing CHNN binary rejected cleanly with MODEL_FETCH_FAILED', { error: missingErr.message });

    // Confirm primary valid controller continues functioning unaffected
    const stillWorking = await ctrl.analyze({ tabId: 10, requestId: 'post-error-ok', fen: whiteTurnFen });
    assert(stillWorking.bestMove && !stillWorking.aborted);
    pass(20, 'Neural errors stay isolated without degrading valid analysis', { postErrorBest: stillWorking.bestMove });

    // -------------------------------------------------------------------------
    // Benchmarks: 30 diverse d1+q2 searches + queued latency + memory snapshot
    // -------------------------------------------------------------------------
    const benchFens = makeBenchList(sampleFens);
    await ctrl.analyze({ tabId: 99, fen: benchFens[0], searchDepth: 1, quiescenceDepth: 2 });

    const searchElapsed = [];
    const roundTrips = [];
    const nodesArr = [];
    for (let i = 0; i < benchFens.length; i++) {
      const r = await ctrl.analyze({
        tabId: 99,
        fen: benchFens[i],
        searchDepth: 1,
        quiescenceDepth: 2,
        nodeLimit: 25000,
      });
      if (!r.terminal) {
        searchElapsed.push(r.elapsedMs);
        roundTrips.push(r.roundTripMs);
        nodesArr.push(r.nodes);
      }
    }

    const sortedEl = searchElapsed.slice().sort((a, b) => a - b);
    const sortedRt = roundTrips.slice().sort((a, b) => a - b);
    const heapAfter = global.performance && global.performance.memory
      ? global.performance.memory.usedJSHeapSize
      : null;

    const resourcesLoaded = (global.performance && typeof global.performance.getEntriesByType === 'function')
      ? global.performance.getEntriesByType('resource').map((r) => r.name)
      : [];

    const report = {
      checksPassed: checks.length,
      totalChecks: 20,
      checks,
      benchmarks: {
        workerStartupMs: readyEvent.data.workerStartupMs,
        workerInitMs: readyEvent.data.initMs,
        totalInitMs: readyEvent.data.totalInitMs,
        restartDurationMs,
        queueWaitSampleMs: rB2.queueWaitMs,
        d1q2Samples: sortedEl.length,
        d1q2SearchMedianMs: percentile(sortedEl, 0.5),
        d1q2SearchP95Ms: percentile(sortedEl, 0.95),
        d1q2SearchMaxMs: percentile(sortedEl, 1.0),
        d1q2RoundTripMedianMs: percentile(sortedRt, 0.5),
        d1q2RoundTripP95Ms: percentile(sortedRt, 0.95),
        avgNodes: nodesArr.length ? Math.round(nodesArr.reduce((a, b) => a + b, 0) / nodesArr.length) : 0,
      },
      memory: {
        heapBeforeBytes: heapBefore,
        heapAfterBytes: heapAfter,
        heapDeltaMB: (heapBefore != null && heapAfter != null)
          ? Math.round(((heapAfter - heapBefore) / 1048576) * 100) / 100
          : null,
      },
      resourcesLoaded,
    };

    ctrl.destroy();
    logLine('\n' + JSON.stringify(report, null, 2));
    return report;
  }

  global.__CHESSIO_M11_3_2_HARNESS__ = {
    runProductionHarness,
  };

  if (typeof document !== 'undefined') {
    const btn = document.getElementById('btn-run-all');
    if (btn) {
      btn.addEventListener('click', () => {
        runProductionHarness().catch((err) => {
          logLine('\n[FAIL] ' + (err && err.stack ? err.stack : String(err)));
        });
      });
    }
  }
})(window);
