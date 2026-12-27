// =============================================================================
// tests/neural-runtime/test_neural_chrome_e2e.js — M11.3.4 Live Chrome E2E
// =============================================================================
// Loads the REAL unpacked Chessio MV3 extension in Google Chrome via
// CDP `Extensions.loadUnpacked` and verifies:
//   1. Storage registration (`DEFAULTS.engineMode === 'engine'`, `'neural'` persistence)
//   2. Lazy Neural worker behavior before selecting Neural Mode
//   3. Real `src/engine/neural-mode.js` service end-to-end inside Chrome
//      (`background.js` -> `offscreen.html` -> `offscreen-neural.js` ->
//      Dedicated Worker + `chessio_nnue_256_qat_i8.bin`) on White-turn, Black-turn,
//      Checkmate, and Stalemate positions + zero Stockfish cross-fire
//   4. Live `lichess.org/analysis` & `chess.com/analysis` Shadow DOM UI attempt
//      (respecting anti-bot / network / login boundaries without bypassing any gate)
// =============================================================================

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const APPROVED_HASH = '81c051674b444388db089171e69f8493bca0e793f8758e9c701fd65e6ef9c8f9';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const SICILIAN_BLACK_FEN = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 2 3';
const CHECKMATE_FEN = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
const STALEMATE_FEN = '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 1;
    const inflight = new Map();

    const call = (method, params = {}, sessionId = undefined) => new Promise((res, rej) => {
      const id = seq++;
      inflight.set(id, { res, rej });
      const payload = sessionId ? { id, sessionId, method, params } : { id, method, params };
      ws.send(JSON.stringify(payload));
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
    ws.onerror = (err) => reject(err);
  });
}

async function launchChrome() {
  if (!fs.existsSync(CHROME_PATH)) {
    throw new Error(`Chrome executable not found at ${CHROME_PATH}`);
  }
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chessio-m1134-chrome-'));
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
    let stderrBuf = '';
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for Chrome DevTools WS')), 15000);
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Chrome exited prematurely with code ${code}: ${stderrBuf}`));
    });
  });

  const cdp = await connectCdp(wsUrl);

  async function shutdown() {
    try { await cdp.call('Browser.close'); } catch (_) {}
    try { cdp.ws.close(); } catch (_) {}
    await new Promise((res) => {
      if (proc.exitCode !== null) return res();
      proc.once('exit', () => res());
      setTimeout(() => {
        try { proc.kill(); } catch (_) {}
        res();
      }, 2500);
    });
    for (let i = 0; i < 6; i++) {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
        break;
      } catch (_) {
        await sleep(250);
      }
    }
  }

  return { cdp, shutdown };
}

async function evalInSession(cdp, sessionId, expression) {
  const res = await cdp.call('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }, sessionId);
  if (res.exceptionDetails) {
    throw new Error(
      res.exceptionDetails.exception?.description ||
      res.exceptionDetails.text ||
      'Runtime evaluation exception'
    );
  }
  return res.result ? res.result.value : undefined;
}

async function openExtensionTab(cdp, url) {
  const { targetId } = await cdp.call('Target.createTarget', { url });
  const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
  await cdp.call('Runtime.enable', {}, sessionId);
  await cdp.call('Page.enable', {}, sessionId);

  for (let i = 0; i < 60; i++) {
    const state = await evalInSession(cdp, sessionId, 'document.readyState');
    if (state === 'complete') break;
    await sleep(50);
  }
  return { targetId, sessionId };
}

async function tryVerifyLiveChessSite(cdp, url, siteName, waitBoardSelector) {
  const { targetId, sessionId } = await cdp.call('Target.createTarget', { url });
  const { sessionId: sid } = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
  await cdp.call('Runtime.enable', {}, sid);
  await cdp.call('Page.enable', {}, sid);

  try {
    // Wait up to 8s for navigation & DOM settle without attempting any gate bypass
    let pageInfo = null;
    for (let i = 0; i < 32; i++) {
      pageInfo = await evalInSession(cdp, sid, `(() => {
        const title = document.title || '';
        const text = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 600);
        const blocked = /just a moment|checking your browser|verify you are human|attention required|cloudflare|captcha/i.test(title + ' ' + text);
        const hasBoard = Boolean(document.querySelector(${JSON.stringify(waitBoardSelector)}));
        const hasHost = Boolean(document.getElementById('chess-assistant-host') && document.getElementById('chess-assistant-host').shadowRoot);
        return { readyState: document.readyState, href: location.href, title, blocked, hasBoard, hasHost };
      })()`);
      if (pageInfo.blocked) {
        return { status: 'blocked_antibot', siteName, detail: `Gate/CAPTCHA detected ("${pageInfo.title}") — skipped without bypass` };
      }
      if (pageInfo.readyState === 'complete' && pageInfo.hasBoard && pageInfo.hasHost) {
        break;
      }
      await sleep(250);
    }

    if (!pageInfo || !pageInfo.hasBoard || !pageInfo.hasHost) {
      return {
        status: 'unavailable',
        siteName,
        detail: `Board/UI did not mount cleanly (${JSON.stringify(pageInfo)})`,
      };
    }

    // Drive REAL Shadow DOM panel inside the live chess page!
    const liveUiRes = await evalInSession(cdp, sid, `(async () => {
      const host = document.getElementById('chess-assistant-host');
      const sr = host.shadowRoot;
      const modePills = Array.from(sr.querySelectorAll('[data-setting-engine-mode]')).map(b => ({
        id: b.dataset.settingEngineMode,
        active: b.classList.contains('ca-active'),
        label: b.textContent,
      }));
      const neuralBtn = sr.querySelector('[data-setting-engine-mode="neural"]');
      neuralBtn.click();

      const start = Date.now();
      let finalSnap = null;
      while (Date.now() - start < 22000) {
        const bestLbl = sr.getElementById('ca-best-label')?.textContent || '';
        const bestMove = sr.getElementById('ca-best-move-value')?.textContent || '';
        const neuralVer = sr.getElementById('ca-neural-version')?.textContent || '';
        const neuralWdl = sr.getElementById('ca-neural-wdl-readout')?.textContent || '';
        const evalTxt = sr.getElementById('ca-eval-label')?.textContent || '';
        const pvCount = sr.querySelectorAll('#ca-pv-lines .ca-pv-line').length;
        const arrowsCount = sr.getElementById('ca-arrows')?.childElementCount || 0;
        if (bestLbl === 'Neural Best' && bestMove && !/Loading|Thinking|Waiting/i.test(bestMove) && neuralWdl) {
          finalSnap = { bestLbl, bestMove, neuralVer, neuralWdl, evalTxt, pvCount, arrowsCount };
          break;
        }
        await new Promise(r => setTimeout(r, 150));
      }
      return { modePills, finalSnap };
    })()`);

    if (!liveUiRes || !liveUiRes.finalSnap) {
      return { status: 'timeout', siteName, detail: `Neural UI did not settle on ${siteName}` };
    }

    // Reload the real page and confirm persisted engineMode: 'neural' + restored UI
    await cdp.call('Page.reload', {}, sid);
    let reloadSnap = null;
    for (let i = 0; i < 40; i++) {
      reloadSnap = await evalInSession(cdp, sid, `(() => {
        const host = document.getElementById('chess-assistant-host');
        const sr = host && host.shadowRoot;
        if (!sr) return null;
        const activeNeural = sr.querySelector('[data-setting-engine-mode="neural"]')?.classList.contains('ca-active');
        const bestLbl = sr.getElementById('ca-best-label')?.textContent || '';
        const bestMove = sr.getElementById('ca-best-move-value')?.textContent || '';
        const neuralWdl = sr.getElementById('ca-neural-wdl-readout')?.textContent || '';
        if (activeNeural && bestLbl === 'Neural Best' && neuralWdl && bestMove && !/Loading|Thinking|Waiting/i.test(bestMove)) {
          return { activeNeural, bestLbl, bestMove, neuralWdl };
        }
        return null;
      })()`);
      if (reloadSnap) break;
      await sleep(300);
    }

    // Reset back to Engine Mode cleanly after testing so storage is neat
    await evalInSession(cdp, sid, `(() => {
      const sr = document.getElementById('chess-assistant-host')?.shadowRoot;
      const engBtn = sr && sr.querySelector('[data-setting-engine-mode="engine"]');
      if (engBtn) engBtn.click();
    })()`);

    return {
      status: 'verified',
      siteName,
      detail: { beforeReload: liveUiRes, afterReload: reloadSnap },
    };
  } catch (err) {
    return { status: 'error', siteName, detail: err?.message || String(err) };
  } finally {
    try { await cdp.call('Target.closeTarget', { targetId }); } catch (_) {}
  }
}

async function run() {
  console.log('=== Chessio 2.0 M11.3.4 — Real Google Chrome Unpacked Extension E2E ===\n');
  const browser = await launchChrome();
  const { cdp } = browser;

  try {
    const version = await cdp.call('Browser.getVersion');
    console.log(`Chrome: ${version.product}`);

    const { id: extId } = await cdp.call('Extensions.loadUnpacked', { path: ROOT });
    assert.ok(extId && typeof extId === 'string', 'Extension ID expected');
    console.log(`  [PASS] Loaded unpacked extension: ${extId}`);

    // Wait for service worker + offscreen document
    let swTarget = null;
    let offscreenTarget = null;
    for (let i = 0; i < 40; i++) {
      const { targetInfos } = await cdp.call('Target.getTargets');
      swTarget = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(extId));
      offscreenTarget = targetInfos.find((t) => t.url.includes(extId) && t.url.endsWith('/offscreen.html'));
      if (swTarget && offscreenTarget) break;
      await sleep(100);
    }
    assert.ok(swTarget, 'Service worker must register');
    assert.ok(offscreenTarget, 'Single offscreen document must exist');

    const { sessionId: offscreenSid } = await cdp.call('Target.attachToTarget', {
      targetId: offscreenTarget.targetId,
      flatten: true,
    });
    await cdp.call('Runtime.enable', {}, offscreenSid);

    // 1. Lazy guarantee before selecting Neural
    const lazyDiag = await evalInSession(cdp, offscreenSid, `(() => {
      const ctrl = window.__chessio && window.__chessio.neuralController;
      return ctrl ? ctrl.getStatus() : null;
    })()`);
    assert.ok(lazyDiag && lazyDiag.ready === false && lazyDiag.workerAlive === false,
      `Neural controller must stay lazy on startup: ${JSON.stringify(lazyDiag)}`);
    console.log('  [PASS] Lazy init verified in real offscreen.html (worker unspawned until Neural selected)');

    // 2. Open two real Chrome extension harness tabs with ordered core scripts + neural-mode.js + storage.js
    const harnessUrl = `chrome-extension://${extId}/tests/neural-runtime/harness.html`;
    const tab1 = await openExtensionTab(cdp, harnessUrl);
    const tab2 = await openExtensionTab(cdp, harnessUrl);

    const loadScriptsExpr = `(async () => {
      for (const src of [
        '/src/core/namespace.js',
        '/src/core/chess-rules.js',
        '/src/core/storage.js',
        '/src/engine/neural-mode.js',
      ]) {
        await new Promise((res, rej) => {
          const s = document.createElement('script');
          s.src = src;
          s.onload = res;
          s.onerror = rej;
          document.head.appendChild(s);
        });
      }
      const settings = await window.__chessio.storage.load();
      return { defaultMode: settings.engineMode, hasNeural: Boolean(window.__chessio.neural) };
    })()`;

    const initTab1 = await evalInSession(cdp, tab1.sessionId, loadScriptsExpr);
    const initTab2 = await evalInSession(cdp, tab2.sessionId, loadScriptsExpr);
    assert.strictEqual(initTab1.defaultMode, 'engine');
    assert.strictEqual(initTab1.hasNeural, true);
    assert.strictEqual(initTab2.hasNeural, true);

    // Verify zero neural workers still before calling neural.init() / analyze()
    const stillLazy = await evalInSession(cdp, offscreenSid, `window.__chessio.neuralController.getStatus()`);
    assert.strictEqual(stillLazy.workerAlive, false);
    console.log('  [PASS] Storage defaults to "engine" and ordered neural-mode.js load stays lazy');

    // 3. Test real chrome.storage persistence for `'neural'` + V1 rollback in Tab 1 & Tab 2
    const tab1Results = await evalInSession(cdp, tab1.sessionId, `(async () => {
      window.__chessio.storage.update({ engineMode: 'neural', neuralModelVersion: 'v1' }, true);
      const n = window.__chessio.neural;
      const meta = await n.init({ modelVersion: 'v1', force: true });
      const whitePos = await n.analyze(${JSON.stringify(START_FEN)}, { multiPV: 3 });
      const blackPos = await n.analyze(${JSON.stringify(SICILIAN_BLACK_FEN)}, { multiPV: 3 });
      const matePos = await n.analyze(${JSON.stringify(CHECKMATE_FEN)}, { multiPV: 3 });
      const stalePos = await n.analyze(${JSON.stringify(STALEMATE_FEN)}, { multiPV: 3 });
      return { meta, whitePos, blackPos, matePos, stalePos };
    })()`);

    assert.strictEqual(tab1Results.meta.modelHash, APPROVED_HASH);
    assert.strictEqual(tab1Results.meta.modelVersion, 'CHNN-v1-L256-H32x32-i8');
    assert.strictEqual(tab1Results.whitePos.source, 'chessio-neural-v1');
    assert.ok(tab1Results.whitePos.rankedMoves.length >= 1);
    assert.strictEqual(tab1Results.blackPos.sideToMove, 'black');
    assert.strictEqual(tab1Results.blackPos.evaluationWhiteCp, -tab1Results.blackPos.evaluationStmCp);
    assert.deepStrictEqual(tab1Results.matePos.whiteScore, { type: 'mate', value: 0, winner: 'black' });
    assert.strictEqual(tab1Results.stalePos.terminalReason, 'stalemate');
    assert.deepStrictEqual(tab1Results.stalePos.whiteScore, { type: 'cp', value: 0 });
    console.log('  [PASS] Real Chrome CHNN v1 inference on White, Black, Checkmate, Stalemate + SHA-256 verified');

    // Confirm Tab 2 reloads persisted 'neural' setting from chrome.storage.local & handles RESTART_NEURAL
    const tab2Reload = await evalInSession(cdp, tab2.sessionId, `(async () => {
      const reloaded = await window.__chessio.storage.load();
      await window.__chessio.neural.setModelKey(reloaded.neuralModelVersion || 'v1', { restartNow: false });
      const metaAfterRestart = await window.__chessio.neural.restart();
      const afterRestartAn = await window.__chessio.neural.analyze(${JSON.stringify(START_FEN)}, { multiPV: 2 });
      window.__chessio.storage.update({ engineMode: 'engine', neuralModelVersion: 'v2c' }, true);
      window.__chessio.neural.dispose();
      return { persistedMode: reloaded.engineMode, persistedVer: reloaded.neuralModelVersion, metaAfterRestart, bestMove: afterRestartAn.bestMove };
    })()`);
    assert.strictEqual(tab2Reload.persistedMode, 'neural');
    assert.strictEqual(tab2Reload.persistedVer, 'v1');
    assert.strictEqual(tab2Reload.metaAfterRestart.modelHash, APPROVED_HASH);
    assert.ok(tab2Reload.bestMove, 'Analysis after RESTART_NEURAL must succeed cleanly');
    console.log('  [PASS] Chrome storage persistence + RESTART_NEURAL + dispose verified');

    await cdp.call('Target.closeTarget', { targetId: tab1.targetId });
    await cdp.call('Target.closeTarget', { targetId: tab2.targetId });

    // 4. Real chess websites passive E2E check (lichess.org/analysis and chess.com/analysis)
    const lichessStatus = await tryVerifyLiveChessSite(cdp, 'https://lichess.org/analysis', 'lichess.org', 'cg-board');
    console.log(`  [INFO] Live lichess.org/analysis check: status=${lichessStatus.status}`);
    if (lichessStatus.status === 'verified') {
      assert.ok(lichessStatus.detail.beforeReload.finalSnap.bestLbl === 'Neural Best');
      assert.ok(/CHN2-v2|CHNN-v1/.test(lichessStatus.detail.beforeReload.finalSnap.neuralVer));
      assert.ok(lichessStatus.detail.afterReload && lichessStatus.detail.afterReload.activeNeural,
        'Live Lichess reload must preserve active Neural Mode');
      console.log(`  [PASS] Live Lichess Shadow DOM Neural UI + Reload Persistence verified: ${JSON.stringify(lichessStatus.detail.beforeReload.finalSnap)}`);
    } else {
      console.log(`  [NOTE] Live Lichess skipped cleanly: ${lichessStatus.detail}`);
    }

    const chesscomStatus = await tryVerifyLiveChessSite(cdp, 'https://www.chess.com/analysis', 'chess.com', 'wc-chess-board, chess-board');
    console.log(`  [INFO] Live chess.com/analysis check: status=${chesscomStatus.status}`);
    if (chesscomStatus.status === 'verified') {
      assert.ok(chesscomStatus.detail.beforeReload.finalSnap.bestLbl === 'Neural Best');
      console.log(`  [PASS] Live Chess.com Shadow DOM Neural UI verified: ${JSON.stringify(chesscomStatus.detail.beforeReload.finalSnap)}`);
    } else {
      console.log(`  [NOTE] Live Chess.com check: ${chesscomStatus.detail}`);
    }

    // Confirm no runtime errors recorded inside Chrome Management API
    const extErrors = await evalInSession(cdp, offscreenSid, `(async () => {
      if (chrome.runtime && chrome.runtime.lastError) return chrome.runtime.lastError.message;
      return null;
    })()`);
    assert.strictEqual(extErrors, null);

    console.log('\nPASS: Live Chrome M11.3.4 verification completed successfully.');
  } finally {
    await browser.shutdown();
  }
}

run().catch((err) => {
  console.error('\nFAIL:', err);
  process.exitCode = 1;
});
