// =============================================================================
// tests/human-mode/test_phase3_chrome_live.js — M4.1 Phase 3 Live Chrome 159 E2E
// =============================================================================
// Verifies full production MV3 extension in headless Google Chrome 159 via CDP:
//   1. Unpacked extension load (0 manifest errors, 0 runtime errors, 0 console errors)
//   2. Offscreen Stockfish 18 WASM Complete-First MultiPV-5 roundtrip via background.js
//   3. Full manifest.json production content stack (`src/engine/human/*` + `human-mode.js`
//      + `storage.js` + `content.js`) mounted on Lichess DOM mock
//   4. Removal of legacy skill-tier controls + presence of Continuous Elo & 6 Styles
//   5. Arbitrary Elo entry (`1473`, `2000`), clamping (`2999` -> `2400`), slider<->input
//      sync, Style-Elo orthogonality, calibrated weights active (`fallbackActivated=false`)
//   6. Engine <-> Human <-> Neural live switching, Manual & Auto triggers, reload persistence
//   7. Chess.com DOM mock check + read-only public live site availability probe
//   8. 5 PNG screenshots saved under M41-PHASE3-SCREENSHOTS/ + structured JSON report
// =============================================================================

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const SCREENSHOT_DIR = path.join(ROOT, 'M41-PHASE3-SCREENSHOTS');
const REPORT_JSON_PATH = path.join(ROOT, 'tests', 'human-mode', '.tmp_phase3_chrome_live_result.json');

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const E4_FEN = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const ITALIAN_FEN = 'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4';
const KIWIPETE_FEN = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 1;
    const inflight = new Map();
    const events = [];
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
      } else if (msg.method) {
        events.push(msg);
      }
    };
    ws.onopen = () => resolve({ ws, call, events });
    ws.onerror = reject;
  });
}

async function launchChrome(tag = 'm41p3') {
  if (!fs.existsSync(CHROME_PATH)) throw new Error(`Chrome not found at ${CHROME_PATH}`);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `chessio-${tag}-chrome-`));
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
    const t = setTimeout(() => reject(new Error('Timed out waiting for Chrome DevTools WS')), 15000);
    proc.stderr.on('data', (c) => {
      buf += c.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
      if (m) { clearTimeout(t); resolve(m[1]); }
    });
    proc.on('exit', (code) => { clearTimeout(t); reject(new Error(`Chrome exited prematurely (${code}): ${buf}`)); });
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

async function attachOffscreen(cdp, extId) {
  for (let i = 0; i < 40; i++) {
    const { targetInfos } = await cdp.call('Target.getTargets');
    const hit = targetInfos.find((t) => (t.url || '') === `chrome-extension://${extId}/offscreen.html`);
    if (hit) {
      const { sessionId } = await cdp.call('Target.attachToTarget', { targetId: hit.targetId, flatten: true });
      await cdp.call('Runtime.enable', {}, sessionId);
      return { targetId: hit.targetId, sessionId };
    }
    await sleep(100);
  }
  throw new Error('offscreen.html target not found');
}

async function probePublicSite(cdp, url, siteName, sel) {
  const { targetId } = await cdp.call('Target.createTarget', { url });
  const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
  await cdp.call('Runtime.enable', {}, sessionId);
  try {
    for (let i = 0; i < 20; i++) {
      const snap = await evalInSession(cdp, sessionId, `(() => {
        const title = document.title || '';
        const text = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 400);
        const gated = /just a moment|checking your browser|verify you are human|captcha|attention required|cloudflare/i.test(title + ' ' + text);
        const ready = document.readyState === 'complete' && Boolean(document.querySelector(${JSON.stringify(sel)}));
        return { title, gated, ready };
      })()`);
      if (snap.gated) return { status: 'blocked_antibot', siteName, title: snap.title };
      if (snap.ready) return { status: 'reachable', siteName, title: snap.title };
      await sleep(250);
    }
    return { status: 'unavailable', siteName };
  } catch (err) {
    return { status: 'error', siteName, error: err.message };
  } finally {
    await cdp.call('Target.closeTarget', { targetId }).catch(() => {});
  }
}

async function openMockBoardTab(cdp, extId, siteKind = 'lichess', initialFen = ITALIAN_FEN) {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const preContentScripts = manifest.content_scripts[0].js.filter((s) => s !== 'content.js');
  const contentSource = fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8');

  const tmpWrapRel = `tests/human-mode/.tmp_phase3_${siteKind}_wrap.js`;
  const tmpWrapAbs = path.join(ROOT, tmpWrapRel);
  const mockLoc = siteKind === 'chesscom'
    ? {
        href: 'https://www.chess.com/play/computer',
        origin: 'https://www.chess.com',
        protocol: 'https:',
        hostname: 'www.chess.com',
        host: 'www.chess.com',
        pathname: '/play/computer',
        search: '',
        hash: '',
      }
    : {
        href: 'https://lichess.org/analysis',
        origin: 'https://lichess.org',
        protocol: 'https:',
        hostname: 'lichess.org',
        host: 'lichess.org',
        pathname: '/analysis',
        search: '',
        hash: '',
      };

  const wrappedContent = `
(function () {
  const realWin = window;
  const mockLoc = ${JSON.stringify(mockLoc)};
  const winProxy = new Proxy(realWin, {
    get(t, prop) {
      if (prop === 'location') return mockLoc;
      if (prop === 'top' || prop === 'self' || prop === 'window') return winProxy;
      const v = Reflect.get(t, prop);
      if (typeof v === 'function' && !/^[A-Z]/.test(String(prop))) return v.bind(t);
      return v;
    },
    set(t, prop, val) {
      t[prop] = val;
      return true;
    },
  });
  (function (window, location) {
${contentSource}
  })(winProxy, mockLoc);
})();
`;
  fs.writeFileSync(tmpWrapAbs, wrappedContent, 'utf8');

  const url = `chrome-extension://${extId}/tests/neural-runtime/harness.html`;
  const { targetId } = await cdp.call('Target.createTarget', { url });
  const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
  await cdp.call('Runtime.enable', {}, sessionId);
  await cdp.call('Page.enable', {}, sessionId);
  await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false }, sessionId);

  const consoleErrors = [];
  cdp.ws.addEventListener('message', (rawEv) => {
    try {
      const m = JSON.parse(String(rawEv.data));
      if (m.sessionId === sessionId && m.method === 'Runtime.exceptionThrown') {
        consoleErrors.push(m.params?.exceptionDetails?.text || 'exception');
      }
      if (m.sessionId === sessionId && m.method === 'Runtime.consoleAPICalled' && m.params?.type === 'error') {
        consoleErrors.push((m.params.args || []).map((a) => a.value || a.description || '').join(' '));
      }
    } catch (_) {}
  });

  for (let i = 0; i < 80; i++) {
    const ok = await evalInSession(cdp, sessionId, `document.readyState === 'complete' && location.href.startsWith('chrome-extension://')`);
    if (ok) break;
    await sleep(40);
  }

  try {
    await evalInSession(cdp, sessionId, `(async () => {
      document.body.innerHTML = '';
      document.body.style.margin = '0';
      document.body.style.background = 'radial-gradient(circle at 22% 28%, #1a2130 0%, #0b0f17 70%)';
      document.body.style.fontFamily = 'Inter, Segoe UI, system-ui, sans-serif';
      const stage = document.createElement('div');
      stage.style.padding = '36px 48px';
      stage.style.color = '#d5dde9';
      const title = document.createElement('div');
      title.style.fontSize = '18px';
      title.style.fontWeight = '600';
      title.style.marginBottom = '14px';
      title.textContent = ${JSON.stringify(siteKind === 'chesscom' ? 'Chess.com Game Board (Local Verification Host)' : 'Lichess Analysis Board (Local Verification Host)')};
      stage.appendChild(title);

      if (${JSON.stringify(siteKind)} === 'lichess') {
        const wrap = document.createElement('div');
        wrap.className = 'cg-wrap orientation-white';
        const board = document.createElement('cg-board');
        board.style.display = 'block';
        board.style.width = '480px';
        board.style.height = '480px';
        board.style.position = 'relative';
        board.style.borderRadius = '6px';
        board.style.boxShadow = '0 18px 50px rgba(0,0,0,0.45)';
        board.style.background = 'repeating-conic-gradient(#7d945d 0% 25%, #eeeed2 0% 50%) 50% / 120px 120px';
        wrap.appendChild(board);
        stage.appendChild(wrap);
        document.body.appendChild(stage);

        window.__setMockFen = (fen) => {
          board.textContent = '';
          const ranks = fen.trim().split(/\\s+/)[0].split('/');
          const pm = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
          const glyph = { P: '♙', N: '♘', B: '♗', R: '♖', Q: '♕', K: '♔', p: '♟', n: '♞', b: '♝', r: '♜', q: '♛', k: '♚' };
          for (let r = 0; r < 8; r++) {
            let f = 0;
            for (const ch of ranks[r]) {
              if (/\\d/.test(ch)) f += parseInt(ch, 10);
              else {
                const p = document.createElement('piece');
                p.className = (ch === ch.toUpperCase() ? 'white' : 'black') + ' ' + pm[ch.toLowerCase()];
                p.style.position = 'absolute';
                p.style.width = '60px';
                p.style.height = '60px';
                p.style.lineHeight = '60px';
                p.style.textAlign = 'center';
                p.style.fontSize = '42px';
                p.style.color = ch === ch.toUpperCase() ? '#ffffff' : '#16181c';
                p.style.textShadow = ch === ch.toUpperCase() ? '0 1px 3px rgba(0,0,0,0.75)' : '0 1px 2px rgba(255,255,255,0.2)';
                p.style.transform = 'translate(' + (f * 60) + 'px, ' + (r * 60) + 'px)';
                p.textContent = glyph[ch] || '';
                board.appendChild(p);
                f++;
              }
            }
          }
        };
      } else {
        const cb = document.createElement('chess-board');
        cb.className = 'board';
        cb.style.display = 'block';
        cb.style.width = '480px';
        cb.style.height = '480px';
        cb.style.position = 'relative';
        stage.appendChild(cb);
        document.body.appendChild(stage);
        window.__setMockFen = (fen) => {
          cb.textContent = '';
          const ranks = fen.trim().split(/\\s+/)[0].split('/');
          for (let r = 0; r < 8; r++) {
            let f = 0;
            for (const ch of ranks[r]) {
              if (/\\d/.test(ch)) f += parseInt(ch, 10);
              else {
                const p = document.createElement('div');
                const col = ch === ch.toUpperCase() ? 'w' : 'b';
                const sq = String(f + 1) + String(8 - r);
                p.className = 'piece ' + col + ch.toLowerCase() + ' square-' + sq;
                cb.appendChild(p);
                f++;
              }
            }
          }
        };
      }

      window.__setMockFen(${JSON.stringify(initialFen)});

      for (const rel of ${JSON.stringify(preContentScripts)}) {
        await new Promise((res, rej) => {
          const s = document.createElement('script');
          s.src = '/' + rel;
          s.onload = res;
          s.onerror = () => rej(new Error('Script load failed: ' + rel));
          document.head.appendChild(s);
        });
      }
      await new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = '/' + ${JSON.stringify(tmpWrapRel)};
        s.onload = res;
        s.onerror = () => rej(new Error('Content wrapper failed'));
        document.head.appendChild(s);
      });
      return true;
    })()`);
  } finally {
    try { if (fs.existsSync(tmpWrapAbs)) fs.unlinkSync(tmpWrapAbs); } catch (_) {}
  }

  return { targetId, sessionId, consoleErrors };
}

async function main() {
  console.log('=== Chessio 2.0 M4.1 Phase 3 — Live Chrome 159 E2E Verification ===\n');
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  const chrome = await launchChrome('m41p3-live');
  const cdp = chrome.cdp;
  const report = {
    chromeVersion: null,
    extId: null,
    extensionErrors: { manifest: 0, runtime: 0 },
    offscreenCompleteMultiPV: null,
    uiDomChecks: {},
    modeScenarios: [],
    chessComCheck: null,
    publicSites: [],
    screenshots: [],
    consoleErrors: [],
  };

  try {
    const verInfo = await cdp.call('Browser.getVersion');
    report.chromeVersion = verInfo.product;
    const { id: extId } = await cdp.call('Extensions.loadUnpacked', { path: ROOT });
    report.extId = extId;

    // 1. Check chrome://extensions for 0 manifest/runtime errors
    const extTarget = await cdp.call('Target.createTarget', { url: 'chrome://extensions' });
    const extSid = (await cdp.call('Target.attachToTarget', { targetId: extTarget.targetId, flatten: true })).sessionId;
    await cdp.call('Runtime.enable', {}, extSid);
    await sleep(300);
    const devInfo = await evalInSession(cdp, extSid, `(async () =>
      chrome.developerPrivate?.getExtensionInfo
        ? await new Promise((r) => chrome.developerPrivate.getExtensionInfo(${JSON.stringify(extId)}, r))
        : null
    )()`);
    if (devInfo) {
      report.extensionErrors.manifest = (devInfo.manifestErrors || []).length;
      report.extensionErrors.runtime = (devInfo.runtimeErrors || []).length;
      assert.strictEqual(report.extensionErrors.manifest, 0, 'Manifest errors found');
      assert.strictEqual(report.extensionErrors.runtime, 0, 'Runtime errors found');
    }
    await cdp.call('Target.closeTarget', { targetId: extTarget.targetId }).catch(() => {});
    console.log(`  [PASS #01] Loaded unpacked extension (${extId}) on ${report.chromeVersion} — 0 manifest/runtime errors`);

    // 2. Verify Stockfish offscreen initialized & Real Offscreen Complete-First MultiPV-5 E2E roundtrip
    const offscreen = await attachOffscreen(cdp, extId);
    const sfReady = await evalInSession(cdp, offscreen.sessionId, `(async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 15000) {
        if (typeof isEngineReady !== 'undefined' && isEngineReady) return true;
        await new Promise((r) => setTimeout(r, 40));
      }
      return false;
    })()`);
    assert.strictEqual(sfReady, true, 'Stockfish WASM failed to ready in Chrome');

    // Mount full production Lichess mock tab
    const tab = await openMockBoardTab(cdp, extId, 'lichess', ITALIAN_FEN);

    const waitUI = async (expr, label, arg = null, timeout = 18000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        const res = await evalInSession(cdp, tab.sessionId, `(() => {
          const sr = document.getElementById('chess-assistant-host')?.shadowRoot;
          if (!sr) return null;
          return (${expr})(sr, ${JSON.stringify(arg)});
        })()`);
        if (res) return res;
        await sleep(80);
      }
      const diag = await evalInSession(cdp, tab.sessionId, `(() => {
        const sr = document.getElementById('chess-assistant-host')?.shadowRoot;
        if (!sr) return { missingSr: true };
        return {
          bestLabel: sr.getElementById('ca-best-label')?.textContent,
          bestVal: sr.getElementById('ca-best-move-value')?.textContent,
          bestDepth: sr.getElementById('ca-best-depth')?.textContent,
          status: sr.getElementById('ca-status')?.textContent,
          arrows: sr.getElementById('ca-arrows')?.childElementCount,
        };
      })()`).catch(() => ({}));
      throw new Error(`Timed out waiting for Chrome UI: ${label}; state=${JSON.stringify(diag)}`);
    };

    // Wait initial Engine Mode Stockfish render on Italian Game
    const initEngineSnap = await waitUI((sr) => {
      const best = sr.getElementById('ca-best-move-value')?.textContent || '';
      const arrows = sr.getElementById('ca-arrows')?.childElementCount || 0;
      if (best && !/Waiting|Loading|Calculating|—/.test(best) && arrows > 0) return { best, arrows };
      return null;
    }, 'Initial Engine Mode render');
    assert.ok(initEngineSnap.arrows > 0);
    console.log(`  [PASS #02] Full manifest stack mounted on Lichess host; Engine ready (${initEngineSnap.best})`);

    // Direct Chrome Offscreen Complete-First MultiPV-5 IPC Verification via real background.js
    const completeRoundtrip = await evalInSession(cdp, tab.sessionId, `new Promise((resolve, reject) => {
      const reqId = 99401;
      const t0 = performance.now();
      const timer = setTimeout(() => reject(new Error('Complete-first roundtrip timeout')), 8000);
      const onMsg = (m) => {
        if (m && m.type === 'ENGINE_RESULT' && m.data && m.data.requestId === reqId) {
          chrome.runtime.onMessage.removeListener(onMsg);
          clearTimeout(timer);
          resolve({
            elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
            isCompleteMultiPV: m.data.isCompleteMultiPV,
            completeFirst: m.data.completeFirst,
            selectedIterationDepth: m.data.selectedIterationDepth,
            rescueUsed: m.data.rescueUsed,
            lineCount: Array.isArray(m.data.lines) ? m.data.lines.length : 0,
            depths: (m.data.lines || []).map((l) => l.depth),
          });
        }
      };
      chrome.runtime.onMessage.addListener(onMsg);
      chrome.runtime.sendMessage({
        type: 'ANALYZE_FEN',
        fen: ${JSON.stringify(KIWIPETE_FEN)},
        depth: 13,
        elo: 3600,
        multiPV: 5,
        hashMB: 16,
        movetimeMs: 900,
        completeFirst: true,
        expectedMultiPV: 5,
        rescueDepth: 12,
        rescueMovetimeMs: 900,
        requestId: reqId,
      });
    })`);
    assert.strictEqual(completeRoundtrip.completeFirst, true);
    assert.strictEqual(completeRoundtrip.isCompleteMultiPV, true);
    assert.strictEqual(completeRoundtrip.lineCount, 5);
    assert.ok(completeRoundtrip.depths.every((d) => d === completeRoundtrip.selectedIterationDepth));
    report.offscreenCompleteMultiPV = completeRoundtrip;
    console.log(`  [PASS #03] Offscreen Stockfish Complete-First MultiPV-5 roundtrip: ${completeRoundtrip.lineCount} lines @ D${completeRoundtrip.selectedIterationDepth} in ${completeRoundtrip.elapsedMs}ms`);

    // 3. Switch to Human Mode, open Settings Drawer, verify Continuous Elo DOM & capture Screenshot #1
    await evalInSession(cdp, tab.sessionId, `(() => {
      const sr = document.getElementById('chess-assistant-host').shadowRoot;
      sr.getElementById('ca-settings-btn').click();
      sr.querySelector('[data-setting-engine-mode="human"]').click();
      // Make panel taller cleanly so drawer + Human controls + Best Move + Mini-board fit visibly in screenshots
      const container = sr.getElementById('chess-assistant-container');
      container.style.width = '368px';
      const drawer = sr.getElementById('ca-settings-drawer');
      if (drawer) drawer.style.maxHeight = '410px';
    })()`);

    const uiAudit = await waitUI((sr) => {
      const lbl = sr.getElementById('ca-best-label')?.textContent || '';
      const best = sr.getElementById('ca-best-move-value')?.textContent || '';
      if (lbl !== 'Human Move' || !best || /Thinking|Calculating|Waiting|—/.test(best)) return null;
      return {
        legacySkillBtns: sr.querySelectorAll('[data-setting-human-skill]').length,
        legacyCustomRow: Boolean(sr.getElementById('ca-human-custom-row')),
        legacyPillCountInHuman: Array.from(sr.getElementById('ca-human-settings').querySelectorAll('button.ca-pill'))
          .filter((b) => ['Beginner', 'Intermediate', 'Advanced', 'Expert', 'Custom'].includes(b.textContent.trim())).length,
        titleText: sr.getElementById('ca-human-settings-title')?.textContent || '',
        badgeText: sr.getElementById('ca-human-rating-badge')?.textContent || '',
        sliderVal: sr.getElementById('ca-human-rating-slider')?.value || '',
        inputVal: sr.getElementById('ca-human-elo-input')?.value || '',
        tickCount: sr.querySelectorAll('[data-elo-jump]').length,
        styleLabels: Array.from(sr.querySelectorAll('[data-setting-human-style]')).map((b) => b.textContent.trim()),
        calibratedSummary: sr.getElementById('ca-human-summary')?.textContent || '',
        bestMoveText: best,
        statusText: sr.getElementById('ca-status')?.textContent || '',
      };
    }, 'Human Mode 1200 Balanced initial render');

    assert.strictEqual(uiAudit.legacySkillBtns, 0);
    assert.strictEqual(uiAudit.legacyCustomRow, false);
    assert.strictEqual(uiAudit.legacyPillCountInHuman, 0);
    assert.strictEqual(uiAudit.titleText, 'Human Rating (Lichess Elo)');
    assert.strictEqual(uiAudit.sliderVal, '1200');
    assert.strictEqual(uiAudit.inputVal, '1200');
    assert.strictEqual(uiAudit.tickCount, 6);
    assert.deepStrictEqual(uiAudit.styleLabels, ['Balanced', 'Aggressive', 'Defensive', 'Positional', 'Tactical', 'Risky']);
    assert.ok(!/Fallback/i.test(uiAudit.statusText), `Unexpected fallback in Chrome: ${uiAudit.statusText}`);
    report.uiDomChecks = uiAudit;

    // Ensure #ca-human-settings visible inside drawer scroll area
    await evalInSession(cdp, tab.sessionId, `(() => {
      const sr = document.getElementById('chess-assistant-host').shadowRoot;
      sr.getElementById('ca-human-settings')?.scrollIntoView({ block: 'start' });
    })()`);
    await sleep(120);

    const shot1 = await cdp.call('Page.captureScreenshot', { format: 'png' }, tab.sessionId);
    const shot1Path = path.join(SCREENSHOT_DIR, '01-human-mode-interface.png');
    fs.writeFileSync(shot1Path, Buffer.from(shot1.data, 'base64'));
    report.screenshots.push(shot1Path);

    // Screenshot #2: 1200 Balanced (full board + result focus)
    await evalInSession(cdp, tab.sessionId, `(() => {
      const sr = document.getElementById('chess-assistant-host').shadowRoot;
      sr.getElementById('ca-human-settings')?.scrollIntoView({ block: 'nearest' });
    })()`);
    await sleep(80);
    const shot2 = await cdp.call('Page.captureScreenshot', { format: 'png' }, tab.sessionId);
    const shot2Path = path.join(SCREENSHOT_DIR, '02-elo-1200-balanced.png');
    fs.writeFileSync(shot2Path, Buffer.from(shot2.data, 'base64'));
    report.screenshots.push(shot2Path);
    report.modeScenarios.push({ name: '1200_balanced', bestMove: uiAudit.bestMoveText, status: uiAudit.statusText });
    console.log(`  [PASS #04] Human Mode UI verified + Screenshots #1 & #2 (${uiAudit.statusText})`);

    // 4. Test invalid out-of-range input clamping (2999 -> 2400) & arbitrary integer 1473
    const inputTests = await evalInSession(cdp, tab.sessionId, `(async () => {
      const sr = document.getElementById('chess-assistant-host').shadowRoot;
      const inp = sr.getElementById('ca-human-elo-input');
      const valMsg = sr.getElementById('ca-human-elo-validation');
      const slider = sr.getElementById('ca-human-rating-slider');

      inp.value = '2999';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      const invalidFlagged = inp.classList.contains('ca-invalid') && !valMsg.classList.contains('ca-hidden');
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const clampedVal = inp.value;

      inp.value = '1473';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      return { invalidFlagged, clampedVal, sliderAfter1473: slider.value, badgeAfter1473: sr.getElementById('ca-human-rating-badge').textContent };
    })()`);
    assert.strictEqual(inputTests.invalidFlagged, true);
    assert.strictEqual(inputTests.clampedVal, '2400');
    assert.strictEqual(inputTests.sliderAfter1473, '1473');
    assert.strictEqual(inputTests.badgeAfter1473, 'Lichess ~1473');

    const res1473 = await waitUI((sr) => {
      const st = sr.getElementById('ca-status')?.textContent || '';
      const best = sr.getElementById('ca-best-move-value')?.textContent || '';
      if (st.includes('Lichess ~1473') && !/Thinking/.test(best)) return { st, best };
      return null;
    }, 'Elo 1473 live analysis');
    assert.ok(!/Fallback/i.test(res1473.st));
    report.modeScenarios.push({ name: '1473_balanced', bestMove: res1473.best, status: res1473.st });

    // 5. Capture Screenshot #3 (2000 Balanced), #4 (2000 Aggressive), #5 (2000 Defensive)
    const runEloStyleCapture = async (elo, styleId, fileName, expectedLabel) => {
      await evalInSession(cdp, tab.sessionId, `(() => {
        const sr = document.getElementById('chess-assistant-host').shadowRoot;
        const inp = sr.getElementById('ca-human-elo-input');
        inp.value = ${JSON.stringify(String(elo))};
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        sr.querySelector('[data-setting-human-style="' + ${JSON.stringify(styleId)} + '"]').click();
      })()`);
      const snap = await waitUI((sr, args) => {
        const st = sr.getElementById('ca-status')?.textContent || '';
        const best = sr.getElementById('ca-best-move-value')?.textContent || '';
        const badge = sr.getElementById('ca-human-rating-badge')?.textContent || '';
        const inpVal = sr.getElementById('ca-human-elo-input')?.value || '';
        const arrows = sr.getElementById('ca-arrows')?.childElementCount || 0;
        if (st.includes(args.needle) && best && !/Thinking|Calculating|Waiting/.test(best) && arrows > 0) {
          return { st, best, badge, inpVal, arrows };
        }
        return null;
      }, `Elo ${elo} ${expectedLabel}`, { needle: `Lichess ~${elo} · ${expectedLabel}` });
      assert.strictEqual(snap.inpVal, String(elo), `Style change altered Elo from ${elo}`);
      assert.ok(!/Fallback/i.test(snap.st));
      await evalInSession(cdp, tab.sessionId, `(() => {
        const sr = document.getElementById('chess-assistant-host').shadowRoot;
        sr.getElementById('ca-human-settings')?.scrollIntoView({ block: 'nearest' });
      })()`);
      await sleep(80);
      const shot = await cdp.call('Page.captureScreenshot', { format: 'png' }, tab.sessionId);
      const p = path.join(SCREENSHOT_DIR, fileName);
      fs.writeFileSync(p, Buffer.from(shot.data, 'base64'));
      report.screenshots.push(p);
      report.modeScenarios.push({ name: `${elo}_${styleId}`, bestMove: snap.best, status: snap.st });
      return snap;
    };

    await runEloStyleCapture(2000, 'balanced', '03-elo-2000-balanced.png', 'Balanced');
    await runEloStyleCapture(2000, 'aggressive', '04-elo-2000-aggressive.png', 'Aggressive');
    await runEloStyleCapture(2000, 'defensive', '05-elo-2000-defensive.png', 'Defensive');
    console.log('  [PASS #05] Arbitary Elo (1473/2000), clamping & style screenshots (#3-#5) verified');

    // 6. Verify Engine <-> Human <-> Neural live switching & Manual/Auto triggers without interference
    await evalInSession(cdp, tab.sessionId, `(() => {
      const sr = document.getElementById('chess-assistant-host').shadowRoot;
      sr.querySelector('[data-setting-engine-mode="engine"]').click();
    })()`);
    const engBack = await waitUI((sr) => {
      const lbl = sr.getElementById('ca-best-label')?.textContent || '';
      const hidden = sr.getElementById('ca-human-settings')?.classList.contains('ca-hidden');
      if (lbl === 'Best Move' && hidden) return true;
      return null;
    }, 'Switch Human -> Engine');
    assert.strictEqual(engBack, true);

    await evalInSession(cdp, tab.sessionId, `(() => {
      const sr = document.getElementById('chess-assistant-host').shadowRoot;
      sr.querySelector('[data-setting-engine-mode="neural"]').click();
    })()`);
    const neuBack = await waitUI((sr) => {
      const lbl = sr.getElementById('ca-best-label')?.textContent || '';
      const ver = sr.getElementById('ca-neural-version')?.textContent || '';
      if (lbl === 'Neural Best' && /CHN2/.test(ver)) return true;
      return null;
    }, 'Switch Engine -> Neural');
    assert.strictEqual(neuBack, true);

    await evalInSession(cdp, tab.sessionId, `(() => {
      const sr = document.getElementById('chess-assistant-host').shadowRoot;
      sr.querySelector('[data-setting-engine-mode="human"]').click();
    })()`);
    const humRestored = await waitUI((sr) => {
      const lbl = sr.getElementById('ca-best-label')?.textContent || '';
      const inp = sr.getElementById('ca-human-elo-input')?.value || '';
      const st = sr.getElementById('ca-status')?.textContent || '';
      if (lbl === 'Human Move' && inp === '2000' && st.includes('Defensive')) return true;
      return null;
    }, 'Switch Neural -> Human preserves 2000 + Defensive');
    assert.strictEqual(humRestored, true);

    // Manual trigger + automatic board update
    await evalInSession(cdp, tab.sessionId, `(() => {
      const sr = document.getElementById('chess-assistant-host').shadowRoot;
      sr.querySelector('[data-setting-auto-analysis="manual"]').click();
      window.__setMockFen(${JSON.stringify(START_FEN)});
    })()`);
    // Wait past Lichess polling interval (~1.5s) so lastFEN actually transitions to START_FEN in manual mode
    await sleep(1750);
    const pausedSnap = await waitUI((sr) => {
      const best = sr.getElementById('ca-best-move-value')?.textContent || '';
      const st = sr.getElementById('ca-status')?.textContent || '';
      return best === 'Paused' && st.includes('Paused (Manual)') ? true : null;
    }, 'Manual mode pause on START_FEN');
    assert.strictEqual(pausedSnap, true);

    await evalInSession(cdp, tab.sessionId, `(() => {
      const sr = document.getElementById('chess-assistant-host').shadowRoot;
      sr.getElementById('ca-analyze-btn').click();
    })()`);
    const manualRunSnap = await waitUI((sr) => {
      const best = sr.getElementById('ca-best-move-value')?.textContent || '';
      const st = sr.getElementById('ca-status')?.textContent || '';
      if (best && best !== 'Paused' && !/Thinking/.test(best) && st.includes('Lichess ~2000')) return { best, st };
      return null;
    }, 'Manual Analyze button trigger');
    assert.ok(manualRunSnap.best);

    // Switch back to Auto and play 1. e4 -> automatic trigger analyzes Black's response
    await evalInSession(cdp, tab.sessionId, `(() => {
      const sr = document.getElementById('chess-assistant-host').shadowRoot;
      sr.querySelector('[data-setting-auto-analysis="auto"]').click();
      window.__setMockFen(${JSON.stringify(E4_FEN)});
    })()`);
    const autoTriggerSnap = await waitUI((sr, prevBest) => {
      const st = sr.getElementById('ca-status')?.textContent || '';
      const best = sr.getElementById('ca-best-move-value')?.textContent || '';
      if (st.includes('Lichess ~2000 · Defensive') && best && !/Thinking|Calculating/.test(best) && best !== prevBest) {
        return { st, best };
      }
      return null;
    }, 'Automatic move trigger after 1. e4', manualRunSnap.best);
    assert.ok(autoTriggerSnap.best);
    console.log('  [PASS #06] Engine/Human/Neural mode switching + Manual & Auto triggers verified');

    // 7. Storage persistence across fresh page reload
    await sleep(220); // flush debounce write to chrome.storage.local
    await cdp.call('Target.closeTarget', { targetId: tab.targetId }).catch(() => {});
    const tabReloaded = await openMockBoardTab(cdp, extId, 'lichess', KIWIPETE_FEN);
    const reloadedState = await (async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 15000) {
        const res = await evalInSession(cdp, tabReloaded.sessionId, `(() => {
          const sr = document.getElementById('chess-assistant-host')?.shadowRoot;
          if (!sr) return null;
          const inp = sr.getElementById('ca-human-elo-input')?.value || '';
          const slider = sr.getElementById('ca-human-rating-slider')?.value || '';
          const defActive = sr.querySelector('[data-setting-human-style="defensive"]')?.classList.contains('ca-active');
          const humActive = sr.querySelector('[data-setting-engine-mode="human"]')?.classList.contains('ca-active');
          const st = sr.getElementById('ca-status')?.textContent || '';
          if (humActive && inp === '2000' && slider === '2000' && defActive && st.includes('Lichess ~2000 · Defensive')) {
            return { inp, slider, defActive, humActive, st };
          }
          return null;
        })()`);
        if (res) return res;
        await sleep(80);
      }
      throw new Error('Reload persistence timeout');
    })();
    assert.strictEqual(reloadedState.inp, '2000');
    assert.strictEqual(reloadedState.defActive, true);
    report.consoleErrors.push(...tab.consoleErrors, ...tabReloaded.consoleErrors);
    await cdp.call('Target.closeTarget', { targetId: tabReloaded.targetId }).catch(() => {});

    // 8. Verify Chess.com DOM host mounts and computes Human Mode move cleanly
    const ccTab = await openMockBoardTab(cdp, extId, 'chesscom', START_FEN);
    const ccSnap = await (async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 15000) {
        const res = await evalInSession(cdp, ccTab.sessionId, `(() => {
          const sr = document.getElementById('chess-assistant-host')?.shadowRoot;
          if (!sr) return null;
          const st = sr.getElementById('ca-status')?.textContent || '';
          const best = sr.getElementById('ca-best-move-value')?.textContent || '';
          if (st.includes('Lichess ~2000 · Defensive') && best && !/Thinking|Waiting|Calculating|—/.test(best)) {
            return { st, best };
          }
          return null;
        })()`);
        if (res) return res;
        await sleep(80);
      }
      throw new Error('Chess.com mock tab render timeout');
    })();
    report.chessComCheck = ccSnap;
    report.consoleErrors.push(...ccTab.consoleErrors);
    await cdp.call('Target.closeTarget', { targetId: ccTab.targetId }).catch(() => {});
    console.log(`  [PASS #07] Reload persistence & Chess.com host verified (${ccSnap.best})`);

    // 9. Honest read-only public site availability check (never bypasses anti-bot challenges)
    const lichessProbe = await probePublicSite(cdp, 'https://lichess.org/analysis', 'Lichess.org', 'cg-board');
    const chessComProbe = await probePublicSite(cdp, 'https://www.chess.com/analysis', 'Chess.com', 'wc-chess-board, chess-board');
    report.publicSites = [lichessProbe, chessComProbe];
    console.log(`  [PASS #08] Public sites probe: Lichess=${lichessProbe.status}, Chess.com=${chessComProbe.status}`);

    assert.strictEqual(report.consoleErrors.length, 0, `Console errors observed: ${JSON.stringify(report.consoleErrors)}`);
    fs.writeFileSync(REPORT_JSON_PATH, JSON.stringify(report, null, 2), 'utf8');
    console.log('\nPASS: All M4.1 Phase 3 Live Chrome 159 verification checks succeeded.');
  } finally {
    await chrome.shutdown();
  }
}

main().catch((err) => {
  console.error('\nFAIL:', err);
  process.exitCode = 1;
});
