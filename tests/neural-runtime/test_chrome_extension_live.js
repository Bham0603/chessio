// =============================================================================
// tests/neural-runtime/test_chrome_extension_live.js — M11.3.3 Live Chrome Test
// =============================================================================
// Loads the REAL unpacked Chessio MV3 extension in Google Chrome via
// CDP `Extensions.loadUnpacked` (with an isolated temporary profile) and verifies:
//   1. `chrome://extensions` registration & zero manifest/runtime errors
//   2. Real `background.js` MV3 Service Worker + single `offscreen.html` document
//   3. Lazy `offscreen-neural.js` initialization + real CHNN v1 binary & Worker
//   4. Real Stockfish 18 Lite WASM `ANALYZE_FEN` flow
//   5. Two-tab Chrome IPC routing, spoofed tabId rejection, scoped `STOP_NEURAL`,
//      independent `RESTART_NEURAL`, and real tab close (`chrome.tabs.onRemoved`)
//
// Zero changes to production manifest/permissions/files; requires Chrome binary.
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
const SICILIAN_FEN = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
const KIWIPETE_FEN = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1';
const BLACK_DOWN_QUEEN_FEN = '4k3/8/8/8/8/8/3Q4/4K3 b - - 0 1';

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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chessio-m1133-chrome-'));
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

  return { proc, cdp, shutdown };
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

async function setupInboxInTab(cdp, sessionId, label) {
  return evalInSession(cdp, sessionId, `(() => {
    const bgUrl = chrome.runtime.getURL('background.js');
    const outboundTypes = new Set([
      'NEURAL_READY', 'NEURAL_RESULT', 'NEURAL_ERROR',
      'ENGINE_READY', 'ENGINE_PROGRESS', 'ENGINE_RESULT', 'ENGINE_ERROR',
    ]);
    window.__chessioTestLabel = ${JSON.stringify(label)};
    window.__chessioInbox = [];
    window.__chessioDirectOffscreen = [];
    chrome.runtime.onMessage.addListener((msg, sender) => {
      if (!msg || !outboundTypes.has(msg.type)) return;
      const copy = JSON.parse(JSON.stringify(msg));
      if (sender && sender.url === bgUrl && !sender.tab) {
        window.__chessioInbox.push(copy);
      } else {
        window.__chessioDirectOffscreen.push({ senderUrl: sender && sender.url ? sender.url : null, msg: copy });
      }
    });
    return true;
  })()`);
}

async function sendRuntimeFromTab(cdp, sessionId, message) {
  return evalInSession(cdp, sessionId, `(async () => {
    return await new Promise((resolve) => {
      chrome.runtime.sendMessage(${JSON.stringify(message)}, (resp) => {
        resolve({ resp, lastError: chrome.runtime.lastError ? chrome.runtime.lastError.message : null });
      });
    });
  })()`);
}

async function waitForInboxMatch(cdp, sessionId, predicateExpr, timeoutMs = 15000) {
  return evalInSession(cdp, sessionId, `(async () => {
    const start = Date.now();
    const fn = ${predicateExpr};
    while (Date.now() - start < ${timeoutMs}) {
      const hit = window.__chessioInbox.find(fn);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Timeout waiting for tab inbox message (' + window.__chessioTestLabel + '); got=' + JSON.stringify(window.__chessioInbox.map(m => ({ type: m.type, requestId: m.requestId, tabId: m.tabId }))));
  })()`);
}

async function run() {
  console.log('=== Chessio 2.0 M11.3.3 — Live Chrome Unpacked Extension Verification ===\n');
  const browser = await launchChrome();
  const { cdp } = browser;

  try {
    const versionInfo = await cdp.call('Browser.getVersion');
    console.log(`Chrome version: ${versionInfo.product} (${versionInfo.userAgent})`);

    // 1. Load unpacked extension via Chrome CDP Developer API
    const loaded = await cdp.call('Extensions.loadUnpacked', { path: ROOT });
    const extId = loaded.id;
    assert.ok(extId && typeof extId === 'string', 'Expected non-empty loaded extension ID');
    console.log(`  [PASS] Loaded unpacked extension in Chrome: ${extId}`);

    // Wait briefly for Service Worker + single Offscreen Document startup
    let targets = null;
    for (let i = 0; i < 30; i++) {
      const t = await cdp.call('Target.getTargets');
      const sw = t.targetInfos.find((x) => x.type === 'service_worker' && x.url.includes(extId));
      const off = t.targetInfos.find((x) => x.url === `chrome-extension://${extId}/offscreen.html`);
      if (sw && off) {
        targets = t.targetInfos;
        break;
      }
      await sleep(100);
    }
    assert.ok(targets, 'Expected both Chessio service worker and single offscreen.html target');
    const swTargets = targets.filter((t) => t.type === 'service_worker' && t.url.includes(extId));
    const offTargets = targets.filter((t) => t.url === `chrome-extension://${extId}/offscreen.html`);
    assert.strictEqual(swTargets.length, 1, 'Expected exactly 1 background.js service worker');
    assert.strictEqual(offTargets.length, 1, 'Expected exactly 1 offscreen.html document');
    console.log(`  [PASS] Verified 1 Service Worker (${swTargets[0].url}) + 1 Offscreen Document (${offTargets[0].url})`);

    // 2. Navigate to chrome://extensions, inspect Developer Mode & check extension errors
    const extPageTarget = await cdp.call('Target.createTarget', { url: 'chrome://extensions' });
    const extSess = (await cdp.call('Target.attachToTarget', { targetId: extPageTarget.targetId, flatten: true })).sessionId;
    await sleep(600);
    const extUiState = await evalInSession(cdp, extSess, `(async () => {
      const mgr = document.querySelector('extensions-manager');
      const itemList = mgr && mgr.shadowRoot && mgr.shadowRoot.querySelector('extensions-item-list');
      const cards = itemList && itemList.shadowRoot ? Array.from(itemList.shadowRoot.querySelectorAll('extensions-item')) : [];
      const card = cards.find(c => c.getAttribute('id') === ${JSON.stringify(extId)});
      let devInfo = null;
      if (chrome.developerPrivate && chrome.developerPrivate.getExtensionInfo) {
        devInfo = await new Promise((r) => chrome.developerPrivate.getExtensionInfo(${JSON.stringify(extId)}, r));
      }
      if (chrome.developerPrivate && chrome.developerPrivate.updateProfileConfiguration) {
        chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
      }
      return {
        hasManager: Boolean(mgr),
        cardFound: Boolean(card),
        cardName: card && card.data ? card.data.name : null,
        runtimeErrors: devInfo ? devInfo.runtimeErrors : (card && card.data ? card.data.runtimeErrors : []),
        manifestErrors: devInfo ? devInfo.manifestErrors : (card && card.data ? card.data.manifestErrors : []),
        views: devInfo && devInfo.views ? devInfo.views.map(v => ({ type: v.type, url: v.url })) : [],
      };
    })()`);
    assert.strictEqual(extUiState.cardFound, true, 'Extension card must appear on chrome://extensions');
    assert.strictEqual(extUiState.manifestErrors.length, 0, `Unexpected manifestErrors: ${JSON.stringify(extUiState.manifestErrors)}`);
    assert.strictEqual(extUiState.runtimeErrors.length, 0, `Unexpected runtimeErrors: ${JSON.stringify(extUiState.runtimeErrors)}`);
    console.log(`  [PASS] chrome://extensions verified (${extUiState.cardName}, 0 manifest errors, 0 runtime errors)`);

    // 3. Verify lazy Neural state inside real offscreen.html before any PING_NEURAL
    const offSess = (await cdp.call('Target.attachToTarget', { targetId: offTargets[0].targetId, flatten: true })).sessionId;
    const preNeuralStatus = await evalInSession(cdp, offSess, 'window.__chessio?.neuralController?.getStatus()');
    assert.ok(preNeuralStatus, 'neuralController must be attached inside offscreen.html');
    assert.strictEqual(preNeuralStatus.workerAlive, false, 'Neural Worker must remain lazy on startup');
    assert.strictEqual(preNeuralStatus.workerSpawnCount, 0, 'Neural Worker spawnCount must be 0 before PING_NEURAL');
    console.log('  [PASS] Offscreen Neural controller confirmed lazy before PING_NEURAL');

    // 4. Open TWO real Chrome tabs inside the extension origin so real sender.tab.id + chrome.tabs.sendMessage work end-to-end
    const harnessUrlA = `chrome-extension://${extId}/tests/neural-runtime/harness.html?tab=A`;
    const harnessUrlB = `chrome-extension://${extId}/tests/neural-runtime/harness.html?tab=B`;
    const tabATarget = await cdp.call('Target.createTarget', { url: harnessUrlA });
    const tabBTarget = await cdp.call('Target.createTarget', { url: harnessUrlB });
    await sleep(400);

    const sessA = (await cdp.call('Target.attachToTarget', { targetId: tabATarget.targetId, flatten: true })).sessionId;
    const sessB = (await cdp.call('Target.attachToTarget', { targetId: tabBTarget.targetId, flatten: true })).sessionId;
    await setupInboxInTab(cdp, sessA, 'TabA');
    await setupInboxInTab(cdp, sessB, 'TabB');

    // Wait for Stockfish initial boot in offscreen so PING_ENGINE sends targeted ENGINE_READY with tabId
    await evalInSession(cdp, offSess, `(async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 15000) {
        if (typeof isEngineReady !== 'undefined' && isEngineReady) return true;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error('Stockfish did not become ready in offscreen.html');
    })()`);

    const regA = await sendRuntimeFromTab(cdp, sessA, { type: 'CONTENT_SCRIPT_READY' });
    const regB = await sendRuntimeFromTab(cdp, sessB, { type: 'CONTENT_SCRIPT_READY' });
    const tabIdA = regA.resp.tabId;
    const tabIdB = regB.resp.tabId;
    assert.ok(Number.isInteger(tabIdA) && Number.isInteger(tabIdB) && tabIdA !== tabIdB, 'Expected distinct real Chrome tab IDs');
    console.log(`  [PASS] Opened two real Chrome tabs (tabIdA=${tabIdA}, tabIdB=${tabIdB})`);

    // M11.3.3.2 Section 9 (#3-#6): Stockfish sender authentication & state protection in real Chrome
    await evalInSession(cdp, offSess, `(() => {
      window.__sfObs = { enqueuedTabs: [], restartCount: 0, stopCount: 0 };
      const origEnqueue = enqueueSearch;
      enqueueSearch = function (req) {
        window.__sfObs.enqueuedTabs.push({ tabId: req.tabId, requestId: req.requestId });
        return origEnqueue.call(this, req);
      };
      const origStart = startSearch;
      startSearch = function (req) {
        window.__sfObs.enqueuedTabs.push({ tabId: req.tabId, requestId: req.requestId });
        return origStart.call(this, req);
      };
      const origRestart = restartEngine;
      restartEngine = function (tid) {
        window.__sfObs.restartCount += 1;
        return origRestart.call(this, tid);
      };
      const origSend = sendToEngine;
      sendToEngine = function (cmd) {
        if (String(cmd).trim() === 'stop') window.__sfObs.stopCount += 1;
        return origSend.call(this, cmd);
      };
    })()`);

    // 3. Direct tab PING_ENGINE is rejected at offscreen (background ignores PING_ENGINE from tabs, offscreen rejects non-background sender)
    const directPingAck = await sendRuntimeFromTab(cdp, sessA, { type: 'PING_ENGINE', tabId: 99999 });
    assert.strictEqual(directPingAck.resp, undefined, 'Direct tab PING_ENGINE must not receive offscreen response');
    assert.ok(directPingAck.lastError && /port closed/i.test(directPingAck.lastError), `Expected closed port lastError, got ${directPingAck.lastError}`);

    // Direct call to Stockfish listener with untrusted senders (tab sender & extension harness sender) fails closed
    const directUnitReject = await evalInSession(cdp, offSess, `(() => {
      let called = false;
      const rTab = handleStockfishRuntimeMessage({ type: 'PING_ENGINE', tabId: 99999 }, { id: chrome.runtime.id, url: chrome.runtime.getURL('background.js'), tab: { id: 1 } }, () => { called = true; });
      const rExt = handleStockfishRuntimeMessage({ type: 'RESTART_ENGINE', tabId: 1 }, { id: chrome.runtime.id, url: chrome.runtime.getURL('tests/neural-runtime/harness.html') }, () => { called = true; });
      return { rTab, rExt, called };
    })()`);
    assert.strictEqual(directUnitReject.rTab, false);
    assert.strictEqual(directUnitReject.rExt, false);
    assert.strictEqual(directUnitReject.called, false);
    assert.strictEqual(await evalInSession(cdp, offSess, 'window.__sfObs.restartCount'), 0);

    // 4. Direct tab ANALYZE_FEN spoofing tabIdB cannot reach offscreen as tabIdB (background overwrites to tabIdA; offscreen ignores direct msg)
    await sendRuntimeFromTab(cdp, sessA, {
      type: 'ANALYZE_FEN',
      fen: START_FEN,
      tabId: tabIdB,
      depth: 8,
      multiPV: 1,
      requestId: 9994,
    });
    const spoofSfResA = await waitForInboxMatch(cdp, sessA, '(m) => m.type === "ENGINE_RESULT" && m.data && m.data.requestId === 9994', 15000);
    assert.ok(spoofSfResA.data.bestMove);
    const seen9994InB = await evalInSession(cdp, sessB, 'window.__chessioInbox.some(m => m.data && m.data.requestId === 9994)');
    assert.strictEqual(seen9994InB, false, 'Tab B must never receive Tab A spoofed ANALYZE_FEN result');
    const enq9994 = await evalInSession(cdp, offSess, 'window.__sfObs.enqueuedTabs.filter(e => e.requestId === 9994)');
    assert.strictEqual(enq9994.length, 1, `Expected single background-forwarded Stockfish search, got ${JSON.stringify(enq9994)}`);
    assert.strictEqual(enq9994[0].tabId, tabIdA);

    // 5. Direct STOP_ENGINE (without tabId -> reqTab=null if unauthenticated, or spoofing tabIdB) cannot stop Tab B's active search
    await sendRuntimeFromTab(cdp, sessB, {
      type: 'ANALYZE_FEN',
      fen: KIWIPETE_FEN,
      depth: 22,
      movetimeMs: 1200,
      multiPV: 1,
      requestId: 7001,
    });
    await evalInSession(cdp, offSess, `(async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 5000) {
        if (isSearching && activeSearch && activeSearch.requestId === 7001 && activeSearch.tabId === ${tabIdB}) return true;
        await new Promise(r => setTimeout(r, 10));
      }
      throw new Error('Tab B search 7001 never became active');
    })()`);
    const stopsBefore7001 = await evalInSession(cdp, offSess, 'window.__sfObs.stopCount');
    await sendRuntimeFromTab(cdp, sessA, { type: 'STOP_ENGINE', requestId: 7002 });
    await sendRuntimeFromTab(cdp, sessA, { type: 'STOP_ENGINE', tabId: tabIdB, requestId: 7003 });
    const res7001 = await waitForInboxMatch(cdp, sessB, '(m) => m.type === "ENGINE_RESULT" && m.data && m.data.requestId === 7001', 15000);
    assert.ok(res7001.data.bestMove, 'Tab B active Stockfish search 7001 must complete undisturbed');
    assert.strictEqual(await evalInSession(cdp, offSess, 'window.__sfObs.stopCount'), stopsBefore7001, 'Unauthorized/other-tab STOP_ENGINE sent stop');

    // 6. Direct tab RESTART_ENGINE only triggers ONCE via authenticated background forward (never twice from direct delivery)
    const rstBefore = await evalInSession(cdp, offSess, 'window.__sfObs.restartCount');
    await sendRuntimeFromTab(cdp, sessA, { type: 'RESTART_ENGINE' });
    await sleep(100);
    const rstAfter = await evalInSession(cdp, offSess, 'window.__sfObs.restartCount');
    assert.strictEqual(rstAfter, rstBefore + 1, `Expected single restart via background.js, got delta=${rstAfter - rstBefore}`);
    await evalInSession(cdp, offSess, `(async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 15000) {
        if (typeof isEngineReady !== 'undefined' && isEngineReady) return true;
        await new Promise(r => setTimeout(r, 40));
      }
      throw new Error('Stockfish did not recover after RESTART_ENGINE');
    })()`);
    console.log('  [PASS] Stockfish offscreen sender authentication verified in real Chrome (PING/ANALYZE/STOP/RESTART)');

    // 5. Verify existing Stockfish 18 Lite WASM flow end-to-end in real Chrome
    await waitForInboxMatch(cdp, sessA, '(m) => m.type === "ENGINE_READY"', 15000);
    await sendRuntimeFromTab(cdp, sessA, {
      type: 'ANALYZE_FEN',
      fen: START_FEN,
      depth: 10,
      multiPV: 2,
      requestId: 5001,
    });
    const sfRes = await waitForInboxMatch(cdp, sessA, '(m) => m.type === "ENGINE_RESULT" && m.data && m.data.requestId === 5001', 15000);
    assert.ok(sfRes.data.bestMove && sfRes.data.lines.length >= 1, 'Stockfish live analysis failed in Chrome');
    console.log(`  [PASS] Stockfish 18 WASM live flow verified via real background.js (bestMove=${sfRes.data.bestMove})`);

    // Section 7.B: Invalid / spoofed direct requests BEFORE Neural init cannot bypass background or spawn Worker
    const spoofPreAck = await sendRuntimeFromTab(cdp, sessA, {
      type: 'ANALYZE_NEURAL',
      tabId: tabIdB,
      requestId: 'live-pre-spoof',
      fen: START_FEN,
    });
    assert.strictEqual(spoofPreAck.resp.status, 'rejected');
    assert.strictEqual(spoofPreAck.resp.code, 'SPOOFED_TAB_ID');

    const forbidPreAck = await sendRuntimeFromTab(cdp, sessA, {
      type: 'INIT_NEURAL',
      requestId: 'live-pre-forbid',
      modelUrl: 'https://evil.invalid/model.bin',
    });
    assert.strictEqual(forbidPreAck.resp.status, 'rejected');
    assert.strictEqual(forbidPreAck.resp.code, 'FORBIDDEN_OPTION');

    const malPreAck = await sendRuntimeFromTab(cdp, sessA, {
      type: 'ANALYZE_NEURAL',
      requestId: 'live-pre-mal',
      fen: '',
    });
    assert.strictEqual(malPreAck.resp.status, 'rejected');
    assert.strictEqual(malPreAck.resp.code, 'INVALID_REQUEST');

    const tabBPreCount = await evalInSession(cdp, sessB, 'window.__chessioInbox.filter(m => m.type.startsWith("NEURAL_")).length');
    await sendRuntimeFromTab(cdp, sessA, { type: 'TAB_CLOSED', tabId: tabIdB });

    await sleep(100);
    const statusAfterInvalid = await evalInSession(cdp, offSess, 'window.__chessio.neuralController.getStatus()');
    assert.strictEqual(statusAfterInvalid.workerAlive, false, 'Invalid direct requests must not spawn Neural Worker');
    assert.strictEqual(statusAfterInvalid.workerSpawnCount, 0, 'Invalid direct requests caused Worker spawn');
    assert.strictEqual(statusAfterInvalid.lastError, null, 'Invalid direct requests triggered model fetch/init');
    assert.strictEqual(
      await evalInSession(cdp, sessB, 'window.__chessioInbox.filter(m => m.type.startsWith("NEURAL_")).length'),
      tabBPreCount,
      'Tab B received Neural messages from Tab A spoof'
    );
    console.log('  [PASS] Invalid/spoofed direct requests blocked cleanly with 0 Worker spawns & 0 model fetches');

    // Section 7.A: Verify Neural PING -> lazy init (1 Worker) + NEURAL_READY.tabId === tabIdA (Tab B receives nothing)
    const pingAck = await sendRuntimeFromTab(cdp, sessA, { type: 'PING_NEURAL', requestId: 'live-ping-A' });
    assert.strictEqual(pingAck.resp.status, 'neural_ping_forwarded');
    assert.strictEqual(pingAck.resp.tabId, tabIdA);
    const readyA = await waitForInboxMatch(cdp, sessA, '(m) => m.type === "NEURAL_READY" && m.requestId === "live-ping-A"', 20000);
    assert.strictEqual(readyA.tabId, tabIdA);
    assert.strictEqual(readyA.source, 'chessio-neural');
    assert.strictEqual(readyA.data.modelHash, APPROVED_HASH);
    const statusAfterPing = await evalInSession(cdp, offSess, 'window.__chessio.neuralController.getStatus()');
    assert.strictEqual(statusAfterPing.workerSpawnCount, 1, 'Expected strictly 1 Neural Worker spawn for PING_NEURAL');
    const leakedReadyB = await evalInSession(cdp, sessB, 'window.__chessioInbox.some(m => m.type === "NEURAL_READY" && m.requestId === "live-ping-A")');
    assert.strictEqual(leakedReadyB, false, 'Tab B received Tab A NEURAL_READY');
    console.log(`  [PASS] Real Chrome Neural PING -> NEURAL_READY.tabId=${readyA.tabId} (workerSpawnCount=${statusAfterPing.workerSpawnCount})`);

    // Section 7.C: Two-tab simultaneous Neural analysis + STM score check + zero cross-tab leaks
    await Promise.all([
      sendRuntimeFromTab(cdp, sessA, {
        type: 'ANALYZE_NEURAL',
        requestId: 'live-an-A',
        fen: BLACK_DOWN_QUEEN_FEN,
        searchDepth: 1,
        quiescenceDepth: 2,
      }),
      sendRuntimeFromTab(cdp, sessB, {
        type: 'ANALYZE_NEURAL',
        requestId: 'live-an-B',
        fen: SICILIAN_FEN,
        searchDepth: 1,
        quiescenceDepth: 2,
      }),
    ]);

    const [anA, anB] = await Promise.all([
      waitForInboxMatch(cdp, sessA, '(m) => m.type === "NEURAL_RESULT" && m.requestId === "live-an-A"', 15000),
      waitForInboxMatch(cdp, sessB, '(m) => m.type === "NEURAL_RESULT" && m.requestId === "live-an-B"', 15000),
    ]);
    assert.strictEqual(anA.tabId, tabIdA);
    assert.ok(anA.data.evaluationCp < -400, `Expected negative STM score, got ${anA.data.evaluationCp}`);
    assert.strictEqual(anB.tabId, tabIdB);
    assert.strictEqual(anB.data.fen, SICILIAN_FEN);
    assert.strictEqual(await evalInSession(cdp, sessA, 'window.__chessioInbox.some(m => m.requestId === "live-an-B")'), false);
    assert.strictEqual(await evalInSession(cdp, sessB, 'window.__chessioInbox.some(m => m.requestId === "live-an-A" || m.requestId === "live-pre-spoof")'), false);
    console.log('  [PASS] Two-tab Neural analysis strictly isolated in real Chrome');

    // Section 7.D: Scoped STOP_NEURAL + spoofed STOP rejection
    await sendRuntimeFromTab(cdp, sessA, {
      type: 'ANALYZE_NEURAL',
      requestId: 'live-stop-A',
      fen: KIWIPETE_FEN,
      searchDepth: 2,
      quiescenceDepth: 2,
      nodeLimit: 80000,
    });
    await sendRuntimeFromTab(cdp, sessB, {
      type: 'ANALYZE_NEURAL',
      requestId: 'live-keep-B',
      fen: START_FEN,
      searchDepth: 1,
      quiescenceDepth: 2,
    });
    // Tab A tries spoofed STOP_NEURAL naming Tab B -> rejected without disturbing Tab B
    const spoofStopAck = await sendRuntimeFromTab(cdp, sessA, { type: 'STOP_NEURAL', tabId: tabIdB, requestId: 'live-spoof-stop' });
    assert.strictEqual(spoofStopAck.resp.status, 'rejected');
    assert.strictEqual(spoofStopAck.resp.code, 'SPOOFED_TAB_ID');

    await sendRuntimeFromTab(cdp, sessA, { type: 'STOP_NEURAL', requestId: 'live-stop-cmd' });
    const [stoppedA, keptB] = await Promise.all([
      waitForInboxMatch(cdp, sessA, '(m) => m.type === "NEURAL_RESULT" && m.requestId === "live-stop-A"', 15000),
      waitForInboxMatch(cdp, sessB, '(m) => m.type === "NEURAL_RESULT" && m.requestId === "live-keep-B"', 15000),
    ]);
    assert.strictEqual(stoppedA.data.aborted, true);
    assert.strictEqual(keptB.data.aborted, false);
    assert.ok(keptB.data.bestMove);
    console.log('  [PASS] Two-tab scoped STOP_NEURAL & spoofed cancel isolation verified in Chrome');

    // Section 7.E: Independent RESTART_NEURAL + Engine Mode (Stockfish) re-verification
    const rstAck = await sendRuntimeFromTab(cdp, sessB, { type: 'RESTART_NEURAL', requestId: 'live-rst-B', hard: true });
    assert.strictEqual(rstAck.resp.status, 'neural_restarting');
    const rstReadyB = await waitForInboxMatch(cdp, sessB, '(m) => m.type === "NEURAL_READY" && m.requestId === "live-rst-B"', 15000);
    assert.strictEqual(rstReadyB.data.ready, true);
    assert.strictEqual(rstReadyB.tabId, tabIdB);

    await sendRuntimeFromTab(cdp, sessA, {
      type: 'ANALYZE_FEN',
      fen: SICILIAN_FEN,
      depth: 10,
      multiPV: 2,
      requestId: 5002,
    });
    const sfPostRes = await waitForInboxMatch(cdp, sessA, '(m) => m.type === "ENGINE_RESULT" && m.data && m.data.requestId === 5002', 15000);
    assert.ok(sfPostRes.data.bestMove && sfPostRes.data.lines.length >= 1, 'Stockfish post-Neural-restart analysis failed');
    console.log(`  [PASS] Independent RESTART_NEURAL & post-restart Stockfish re-verify passed (bestMove=${sfPostRes.data.bestMove})`);

    // Section 6 #22 & Section 9 #10: Real Tab closure triggers chrome.tabs.onRemoved -> TAB_CLOSED cleanup for BOTH Stockfish and Neural
    await sendRuntimeFromTab(cdp, sessA, {
      type: 'ANALYZE_FEN',
      fen: KIWIPETE_FEN,
      depth: 22,
      movetimeMs: 2500,
      requestId: 8801,
    });
    await sendRuntimeFromTab(cdp, sessB, {
      type: 'ANALYZE_FEN',
      fen: START_FEN,
      depth: 10,
      multiPV: 1,
      requestId: 8802,
    });
    await sendRuntimeFromTab(cdp, sessA, {
      type: 'ANALYZE_NEURAL',
      requestId: 'live-close-A',
      fen: KIWIPETE_FEN,
      searchDepth: 2,
      quiescenceDepth: 2,
      nodeLimit: 80000,
    });
    await sendRuntimeFromTab(cdp, sessB, {
      type: 'ANALYZE_NEURAL',
      requestId: 'live-survivor-B',
      fen: SICILIAN_FEN,
      searchDepth: 1,
      quiescenceDepth: 2,
    });
    await cdp.call('Target.closeTarget', { targetId: tabATarget.targetId });
    const [sfSurvB, survB] = await Promise.all([
      waitForInboxMatch(cdp, sessB, '(m) => m.type === "ENGINE_RESULT" && m.data && m.data.requestId === 8802', 15000),
      waitForInboxMatch(cdp, sessB, '(m) => m.type === "NEURAL_RESULT" && m.requestId === "live-survivor-B"', 15000),
    ]);
    assert.ok(sfSurvB.data.bestMove, 'Surviving Tab B Stockfish analysis failed after Tab A close');
    assert.strictEqual(survB.data.aborted, false);
    assert.ok(survB.data.bestMove);
    await sleep(150);

    const finalTargets = await cdp.call('Target.getTargets');
    const finalOffTargets = finalTargets.targetInfos.filter((t) => t.url === `chrome-extension://${extId}/offscreen.html`);
    assert.strictEqual(finalOffTargets.length, 1, 'Expected still strictly 1 offscreen.html after tab close');

    const finalErrors = await evalInSession(cdp, extSess, `(async () => {
      if (!chrome.developerPrivate || !chrome.developerPrivate.getExtensionInfo) return { runtimeErrors: [], manifestErrors: [] };
      const info = await new Promise((r) => chrome.developerPrivate.getExtensionInfo(${JSON.stringify(extId)}, r));
      return { runtimeErrors: info.runtimeErrors || [], manifestErrors: info.manifestErrors || [] };
    })()`);
    const severeErrors = finalErrors.runtimeErrors.filter((e) => e.severity !== 'WARN');
    const neuralOrBgWarnings = finalErrors.runtimeErrors.filter((e) =>
      String(e.source || '').includes('offscreen-neural') ||
      String(e.source || '').includes('background.js') ||
      String(e.source || '').includes('engine/neural/')
    );
    assert.strictEqual(severeErrors.length, 0, `Severe runtime errors after E2E: ${JSON.stringify(severeErrors)}`);
    assert.strictEqual(neuralOrBgWarnings.length, 0, `Neural/background warnings/errors after E2E: ${JSON.stringify(neuralOrBgWarnings)}`);
    assert.strictEqual(finalErrors.manifestErrors.length, 0, `Manifest errors after E2E: ${JSON.stringify(finalErrors.manifestErrors)}`);
    console.log(`  [PASS] Tab closure cleanup, single offscreen invariant, & 0 severe/Neural/background errors verified (totalLogWarns=${finalErrors.runtimeErrors.length})`);
    if (finalErrors.runtimeErrors.length > 0) {
      console.log('  [INFO] Non-fatal Stockfish logs observed:', JSON.stringify(finalErrors.runtimeErrors.map((e) => ({ severity: e.severity, source: e.source, message: e.message }))));
    }
    console.log('\nLive Chrome Unpacked Extension Verification: ALL CHECKS PASSED.');
  } finally {
    await browser.shutdown();
  }
}

run().catch((err) => {
  console.error('\n[FAIL]', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
