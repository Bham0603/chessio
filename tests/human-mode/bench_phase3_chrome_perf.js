// =============================================================================
// tests/human-mode/bench_phase3_chrome_perf.js — Integrated Chrome E2E Benchmark
// =============================================================================
// Measures end-to-end production Human Mode latency, timing decomposition,
// memory stability, Stockfish MultiPV-5 completeness, and No-SF JS fallback
// inside Google Chrome 159 + real Stockfish 18 Lite WASM offscreen worker.
// =============================================================================

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const OUTPUT_JSON = path.join(ROOT, 'tests', 'human-mode', '.tmp_phase3_perf_benchmark.json');

const BENCH_FENS = [
  'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3',
  'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4',
  'r2q1rk1/ppp2ppp/2n1bn2/2bpp3/4P3/2NP1N2/PPP1BPPP/R1BQ1RK1 w - - 2 8',
  'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1',
  'r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/2NP1N2/PPP1QPPP/R4RK1 w - - 0 10',
  '2r2rk1/1bqnbppp/p2ppn2/1p4B1/3NP3/1BN2Q2/PPP2PPP/R4RK1 b - - 0 12',
  'r2q1rk1/pp2bppp/2n1bn2/3p4/3P4/2NBPN2/PP3PPP/R1BQ1RK1 w - - 2 10',
  '1r4k1/3q1pp1/6n1/b2p2Pp/2pP2b1/p1P5/P1BQrPPB/5NK1 b - - 0 28',
  '8/5pk1/6p1/3P3p/2R5/4P2P/5PP1/3r2K1 w - - 0 38',
  '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1',
  '3r2k1/p4ppp/1p6/3p4/3P4/4P3/PP3PPP/4R1K1 b - - 0 25',
  'rnbqkb1r/pp2pppp/2p2n2/3p4/2PP4/2N5/PP2PPPP/R1BQKBNR w KQkq - 0 4',
  'r1bq1rk1/pppp1ppp/2n2n2/2b1p3/2B1P3/3P1N2/PPP2PPP/RNBQ1RK1 b - - 0 5',
  'r2qk2r/pb1nbppp/1p2pn2/2pp4/3P4/2N1PN2/PP1BBPPP/R2Q1RK1 w kq - 2 9',
  '3q1rk1/1p2bppp/p2pbn2/4p3/4P3/1NN1B3/PPPQ1PPP/2KR3R w - - 4 13',
  'r4rk1/pp1n1ppp/2pbpn2/q7/2BP4/2N1PN2/PP2QPPP/R2R2K1 b - - 2 12',
  '6k1/5ppp/4p3/3pP3/3P4/2P2P2/6PP/6K1 w - - 0 35',
  'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4',
  '2kr3r/ppp2ppp/2n1bn2/3qp3/1P6/2P1PN2/P2PBPPP/RNBQ1RK1 w - - 1 9',
];

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)));
  return Math.round(sorted[idx] * 1000) / 1000;
}

function summarize(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return {
    count: s.length,
    min: Math.round((s[0] ?? 0) * 1000) / 1000,
    mean: s.length ? Math.round((s.reduce((a, b) => a + b, 0) / s.length) * 1000) / 1000 : 0,
    median: percentile(s, 50),
    p95: percentile(s, 95),
    p99: percentile(s, 99),
    max: Math.round((s[s.length - 1] ?? 0) * 1000) / 1000,
  };
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 1;
    const inflight = new Map();
    const call = (method, params = {}, sessionId = undefined) => new Promise((res, rej) => {
      const id = seq++;
      inflight.set(id, { res, rej });
      ws.send(JSON.stringify(sessionId ? { id, sessionId, method, params } : { id, method, params }));
    });
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && inflight.has(msg.id)) {
        const { res, rej } = inflight.get(msg.id);
        inflight.delete(msg.id);
        if (msg.error) rej(new Error(`${msg.error.message} (${msg.error.code})`));
        else res(msg.result);
      }
    };
    ws.onopen = () => resolve({ ws, call });
    ws.onerror = reject;
  });
}

async function launchChrome() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chessio-m41-bench-'));
  const proc = spawn(CHROME_PATH, [
    '--user-data-dir=' + userDataDir,
    '--remote-debugging-port=0',
    '--enable-unsafe-extension-debugging',
    '--no-first-run',
    '--no-default-browser-check',
    '--headless=new',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('DevTools WS timeout')), 15000);
    proc.stderr.on('data', (c) => {
      buf += c.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
      if (m) { clearTimeout(t); resolve(m[1]); }
    });
    proc.on('exit', (code) => { clearTimeout(t); reject(new Error(`Chrome exit ${code}`)); });
  });
  const cdp = await connectCdp(wsUrl);
  return {
    cdp,
    async shutdown() {
      try { await cdp.call('Browser.close'); } catch (_) {}
      try { cdp.ws.close(); } catch (_) {}
      await new Promise((res) => {
        if (proc.exitCode !== null) return res();
        proc.once('exit', res);
        setTimeout(() => { try { proc.kill(); } catch (_) {} res(); }, 2500);
      });
      for (let i = 0; i < 6; i++) {
        try { fs.rmSync(userDataDir, { recursive: true, force: true }); break; } catch (_) { await sleep(200); }
      }
    },
  };
}

async function evalInSession(cdp, sessionId, expression) {
  const res = await cdp.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval error');
  }
  return res.result ? res.result.value : undefined;
}

async function main() {
  console.log('=== Chessio 2.0 M4.1 Phase 3 — Chrome 159 Integrated E2E Benchmark ===\n');
  const chrome = await launchChrome();
  const cdp = chrome.cdp;

  try {
    const verInfo = await cdp.call('Browser.getVersion');
    const { id: extId } = await cdp.call('Extensions.loadUnpacked', { path: ROOT });

    // Wait Stockfish ready on offscreen
    let offscreenSid = null;
    for (let i = 0; i < 40; i++) {
      const { targetInfos } = await cdp.call('Target.getTargets');
      const hit = targetInfos.find((t) => (t.url || '') === `chrome-extension://${extId}/offscreen.html`);
      if (hit) {
        const res = await cdp.call('Target.attachToTarget', { targetId: hit.targetId, flatten: true });
        offscreenSid = res.sessionId;
        await cdp.call('Runtime.enable', {}, offscreenSid);
        break;
      }
      await sleep(100);
    }
    assert.ok(offscreenSid, 'offscreen.html missing');
    const sfReady = await evalInSession(cdp, offscreenSid, `(async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 15000) {
        if (typeof isEngineReady !== 'undefined' && isEngineReady) return true;
        await new Promise((r) => setTimeout(r, 40));
      }
      return false;
    })()`);
    assert.strictEqual(sfReady, true);

    // Open extension harness and load ALL Human Mode dependencies cleanly (no content.js UI overhead)
    const { targetId } = await cdp.call('Target.createTarget', { url: `chrome-extension://${extId}/tests/neural-runtime/harness.html` });
    const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
    await cdp.call('Runtime.enable', {}, sessionId);

    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
    const scripts = manifest.content_scripts[0].js.filter((s) => s !== 'content.js');

    await evalInSession(cdp, sessionId, `(async () => {
      for (const rel of ${JSON.stringify(scripts)}) {
        await new Promise((res, rej) => {
          const s = document.createElement('script');
          s.src = '/' + rel;
          s.onload = res;
          s.onerror = () => rej(new Error('Load failed: ' + rel));
          document.head.appendChild(s);
        });
      }
      return true;
    })()`);

    // Warmup run so V8 JIT + Stockfish hash are hot
    await evalInSession(cdp, sessionId, `new Promise((resolve) => {
      const onM = (m) => {
        if (m && m.type === 'ENGINE_RESULT' && m.data?.requestId === 50000) {
          chrome.runtime.onMessage.removeListener(onM);
          window.__chessio.human.selectHumanMove(${JSON.stringify(BENCH_FENS[0])}, m.data.lines, { elo: 1200, style: 'balanced', seed: 1 });
          resolve(true);
        }
      };
      chrome.runtime.onMessage.addListener(onM);
      chrome.runtime.sendMessage({
        type: 'ANALYZE_FEN',
        fen: ${JSON.stringify(BENCH_FENS[0])},
        depth: 12,
        elo: 3600,
        multiPV: 5,
        hashMB: 16,
        movetimeMs: 900,
        completeFirst: true,
        expectedMultiPV: 5,
        rescueDepth: 12,
        rescueMovetimeMs: 900,
        requestId: 50000,
      });
    })`);

    // Benchmark 30 runs across (20 positions x Elos [480, 1200, 1600, 2000] + multiple styles)
    const runSpecs = [];
    const elos = [480, 1200, 1600, 2000, 2320];
    const styles = ['balanced', 'aggressive', 'defensive', 'positional', 'tactical', 'risky'];
    for (let i = 0; i < 30; i++) {
      runSpecs.push({
        fen: BENCH_FENS[i % BENCH_FENS.length],
        elo: elos[i % elos.length],
        style: styles[i % styles.length],
        reqId: 51000 + i,
      });
    }

    const benchResult = await evalInSession(cdp, sessionId, `(async () => {
      const h = window.__chessio.human;
      const chess = window.__chessio.chess;
      const cg = window.__chessioExp.candidates;
      const cElo = window.__chessioExp.elo;
      const stylesMod = window.__chessioExp.styles;
      const specs = ${JSON.stringify(runSpecs)};

      const heapBefore = performance.memory ? performance.memory.usedJSHeapSize : null;
      const totalWallMs = [];
      const stockfishIpcMs = [];
      const candGenMs = [];
      const styleScoreMs = [];
      const humanSelectJsMs = [];
      const noSfFallbackJsMs = [];

      let completeCount = 0;
      let timeoutOrPartialCount = 0;
      let rescueCount = 0;
      let legalCount = 0;

      const incompleteDetails = [];
      for (const spec of specs) {
        const rec = h.getRecommendedSearchConfig(spec.elo, { latencyProfile: 'fast_complete' });
        const parsedFen = chess.parseFEN(spec.fen);
        const legalLen = parsedFen ? chess.generateLegalMoves(parsedFen).length : 5;
        const expectedMpv = Math.min(rec.targetMultiPV, Math.max(1, legalLen));
        const tWall0 = performance.now();

        const sfRes = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ timedOut: true, lines: [], isCompleteMultiPV: false }), 5000);
          const onM = (m) => {
            if (m && m.type === 'ENGINE_RESULT' && m.data && m.data.requestId === spec.reqId) {
              chrome.runtime.onMessage.removeListener(onM);
              clearTimeout(timer);
              resolve(m.data);
            }
          };
          chrome.runtime.onMessage.addListener(onM);
          chrome.runtime.sendMessage({
            type: 'ANALYZE_FEN',
            fen: spec.fen,
            depth: rec.depthCap,
            elo: 3600,
            multiPV: rec.targetMultiPV,
            hashMB: 16,
            movetimeMs: rec.movetimeMs,
            completeFirst: true,
            expectedMultiPV: expectedMpv,
            rescueDepth: rec.rescueDepth,
            rescueMovetimeMs: rec.rescueMovetimeMs,
            requestId: spec.reqId,
          });
        });

        const sfElapsed = performance.now() - tWall0;
        stockfishIpcMs.push(sfElapsed);
        if (sfRes.timedOut || !sfRes.isCompleteMultiPV) {
          timeoutOrPartialCount++;
          incompleteDetails.push({
            reqId: spec.reqId,
            fen: spec.fen,
            elo: spec.elo,
            timedOut: Boolean(sfRes.timedOut),
            lineCount: Array.isArray(sfRes.lines) ? sfRes.lines.length : 0,
            selectedDepth: sfRes.selectedIterationDepth,
            expectedMultiPV: sfRes.expectedMultiPV,
            rescueUsed: Boolean(sfRes.rescueUsed),
            sfElapsedMs: Math.round(sfElapsed * 100) / 100,
          });
        }
        if (sfRes.isCompleteMultiPV) completeCount++;
        if (sfRes.rescueUsed) rescueCount++;

        const tJs0 = performance.now();
        const decision = h.selectHumanMove(spec.fen, sfRes.lines || [], { elo: spec.elo, style: spec.style, seed: spec.reqId });
        const jsElapsed = performance.now() - tJs0;
        humanSelectJsMs.push(jsElapsed);
        totalWallMs.push(performance.now() - tWall0);

        if (decision && decision.selectedMove && !decision.meta.fallbackActivated) legalCount++;

        // Fine-grained Stage 1 vs Stage 2 decomposition on same input
        const tCg0 = performance.now();
        const s1 = cg.generateCandidates(spec.fen, sfRes.lines || []);
        candGenMs.push(performance.now() - tCg0);

        const tSt0 = performance.now();
        const adj = s1.candidates.map((c) => stylesMod.computeStyleAdjustment(c, s1.posCtx, spec.elo, spec.style));
        cElo.computeMoveDistribution(s1.posCtx, s1.candidates, spec.elo, adj, { style: spec.style });
        styleScoreMs.push(performance.now() - tSt0);

        // No-SF fallback benchmark (JS-1ply only)
        const tNoSf0 = performance.now();
        const fb = h.selectHumanMove(spec.fen, [], { elo: spec.elo, style: spec.style, seed: spec.reqId });
        noSfFallbackJsMs.push(performance.now() - tNoSf0);
        if (!fb || !fb.selectedMove || !fb.meta.calibratedModelActive) {
          throw new Error('No-SF fallback failed on ' + spec.fen);
        }
      }

      const heapAfter = performance.memory ? performance.memory.usedJSHeapSize : null;
      return {
        runs: specs.length,
        completeCount,
        timeoutOrPartialCount,
        rescueCount,
        incompleteDetails,
        legalCount,
        heapBeforeBytes: heapBefore,
        heapAfterBytes: heapAfter,
        heapDeltaBytes: (heapBefore != null && heapAfter != null) ? (heapAfter - heapBefore) : null,
        totalWallMs,
        stockfishIpcMs,
        humanSelectJsMs,
        candGenMs,
        styleScoreMs,
        noSfFallbackJsMs,
      };
    })()`);

    const offHeap = await evalInSession(cdp, offscreenSid, `performance.memory ? performance.memory.usedJSHeapSize : null`);

    const summary = {
      timestamp: new Date().toISOString(),
      chromeVersion: verInfo.product,
      runs: benchResult.runs,
      completeMultiPVRatePct: Math.round((benchResult.completeCount / benchResult.runs) * 1000) / 10,
      timeoutOrPartialCount: benchResult.timeoutOrPartialCount,
      rescueCount: benchResult.rescueCount,
      incompleteDetails: benchResult.incompleteDetails,
      legalValidCount: benchResult.legalCount,
      totalWallMs: summarize(benchResult.totalWallMs),
      stockfishWasmIpcMs: summarize(benchResult.stockfishIpcMs),
      humanSelectJsMs: summarize(benchResult.humanSelectJsMs),
      stage1CandGenMs: summarize(benchResult.candGenMs),
      stage2ModelAndStyleMs: summarize(benchResult.styleScoreMs),
      noSfFallbackJsMs: summarize(benchResult.noSfFallbackJsMs),
      memory: {
        tabHeapBeforeMB: benchResult.heapBeforeBytes != null ? Math.round(benchResult.heapBeforeBytes / 104857.6) / 10 : null,
        tabHeapAfterMB: benchResult.heapAfterBytes != null ? Math.round(benchResult.heapAfterBytes / 104857.6) / 10 : null,
        tabHeapDeltaKB: benchResult.heapDeltaBytes != null ? Math.round(benchResult.heapDeltaBytes / 102.4) / 10 : null,
        offscreenHeapMB: offHeap != null ? Math.round(offHeap / 104857.6) / 10 : null,
        nodeProcessRssMB: Math.round(process.memoryUsage().rss / 104857.6) / 10,
      },
    };

    fs.writeFileSync(OUTPUT_JSON, JSON.stringify(summary, null, 2), 'utf8');
    console.log('Summary:', JSON.stringify(summary, null, 2));
    assert.strictEqual(summary.legalValidCount, benchResult.runs);
    assert.strictEqual(summary.timeoutOrPartialCount, 0, 'Expected 100% complete MultiPV-5');
    console.log('\nPASS: Integrated Chrome 159 E2E Performance Benchmark completed.');
  } finally {
    await chrome.shutdown();
  }
}

main().catch((err) => {
  console.error('\nFAIL:', err);
  process.exitCode = 1;
});
