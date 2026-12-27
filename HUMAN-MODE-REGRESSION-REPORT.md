# Chessio M4.1 Phase 3 — Human Mode & Regression Test Report

**Production Target:** `C:\Users\bham0\Downloads\chessio-v1.0` (`dev` branch)  
**Test Execution Policy:** Every suite listed below is re-verified directly against final production code edits without skipped assertions or relaxed test expectations.

---

## 1. Test Inventory Executed

| Suite | Scope | Coverage Highlights | Result |
|---|---|---|---|
| `node --check` (53 JS files) | Static syntax | All extension core, background, offscreen, neural, human, content, UI, and test scripts | **53/53 PASS** |
| `tests/human-mode/test_phase3_human_mode.js` | New M4.1 Phase 3 Node integration suite | Storage migration + idempotence, manifest/BG script sync, `ANALYZE_FEN` forwarding, continuous Elo (`400..2400`, `1473`, `2137`), monotonic EV loss (`195.9 -> 96.2`), 6-style distinctness & 2000-Elo parity (`38.4..63.8` vs 1200 `107.8`), offscreen complete-first + rescue + no-hang, JS-1ply fallback, safe fallback diagnostics (`fallbackActivated: true`), Black-STM sign norm, Shadow DOM UI | **6/6 sections PASS** |
| `tests/neural-runtime/test_stockfish_sender_auth.js` | Existing Stockfish security | Sender auth, unauthorized cancel/init rejection, coexistence with Neural | **10/10 PASS** |
| `tests/neural-runtime/test_background_routing.js` | Existing MV3 routing | Multi-tab Neural/Stockfish routing, tab closure cleanup, sender isolation | **35/35 PASS** |
| `tests/neural-runtime/test_neural_mode_ui.js` | Existing Neural service + UI | Storage opt-in, CHNN normalization, Shadow DOM 3-mode UI & isolation | **4/4 sections PASS** |
| `tests/neural-runtime/test_m1135_provenance_and_integration.js` | Existing M11.3.5 integration | Cache isolation, graph series, AI Coach & Game Library provenance | **A–G + UI E2E PASS** |
| `tests/neural-runtime/test_m1146_v2c_integration.js` | Existing Neural V2-C suite | Binary integrity, 2,513-pos parity, storage v2, V2-C <-> V1 rollback UI | **A–H PASS** |
| `tests/neural-runtime/test_m1147_security_and_lifecycle.js` | Existing M11.4.7 QA suite | Static security scan (`eval`/`Function`/`innerHTML`), MV3 guards, recovery | **5/5 PASS** |
| `tests/human-mode/test_phase3_chrome_live.js` | New M4.1 Phase 3 Live Chrome 159 E2E | Unpacked extension errors (`0`), Complete-First MultiPV-5 Stockfish roundtrip, Shadow DOM Continuous Elo & Style interaction (`1200`, `1473`, `2000`, `2999->2400`), Engine<->Human<->Neural switch, Manual/Auto trigger, Reload persistence, Chess.com host, 5 screenshots | **8/8 checks PASS** |
| `tests/human-mode/bench_phase3_chrome_perf.js` | Chrome 159 E2E benchmark | 30 live WASM+JS Human Mode runs, `100%` complete MultiPV, `30/30` legal moves | **PASS (100% complete)** |
| `tests/neural-runtime/test_chrome_extension_live.js` | Existing Chrome MV3 live | Multi-tab Chrome runtime isolation & Stockfish WASM | **PASS** |
| `tests/neural-runtime/test_neural_chrome_e2e.js` | Existing Neural Chrome E2E | Real Chrome CHNN v1 inference + persistence | **PASS** |
| `tests/neural-runtime/test_m1135_chrome_e2e.js` | Existing M11.3.5 Chrome E2E | Provenance, cache isolation, IndexedDB coexistence | **PASS** |
| `tests/neural-runtime/test_m1146_chrome_e2e.js` | Existing V2-C Chrome E2E | V2-C in Chrome 159, parity, 2-tab Stockfish isolation | **PASS** |
| `tests/neural-runtime/test_m1147_chrome_qa.js` | Existing Final Chrome QA & Packaging | 50ms decomposition, 3-tab stress, Full UI acceptance, XSS, Release pkg (`47` files, `20.98 MB`) | **PASS** |

---

## 2. Regressions Found & Resolved During Phase 3 Integration

1. **`storage.js` Write-Back on Corrupt / Non-Integer `humanElo`:** Initial test caught that `storage.load()` healed `humanElo: 'bad_val'` in memory to `1200` but only persisted back to `chrome.storage.local` when `humanElo === undefined` or legacy keys existed. Fixed `load()` condition to persist whenever `raw.humanElo !== currentSettings.humanElo`.
2. **Missing `.ca-hidden` CSS Utility Rule (`styles.css`):** Caught by visually inspecting first-pass Chrome screenshots (`01-human-mode-interface.png`), where `#ca-human-elo-validation` and `#ca-neural-settings` rendered visible while `.ca-hidden` was attached. Restored `.ca-hidden { display: none !important; }` cleanly in `styles.css`.
3. **Existing M11 Harnesses Loading Subset Scripts:** `test_m1135_chrome_e2e.js`, `test_m1146_chrome_e2e.js`, and `test_m1147_chrome_qa.js` inject `/src/engine/human-mode.js` without `/src/engine/human/*`. Because `human-mode.js` surfaces explicit `safeLegalFallback` when Phase 2.1 submodules are absent from a partial test harness, all legacy suites ran cleanly without relaxing assertions while production manifest loads and tests use the complete 6-module runtime (`calibratedModelActive: true`, `fallbackActivated: false`).

All 53 JS files passed syntax checks (`failed=0`) and all 14 automated Node and Chrome suites (`tests/human-mode/*` + `tests/neural-runtime/*`) passed with zero failures (`TOTAL_SUITE_FAILURES=0`) after the final production code edit (`styles.css`).
