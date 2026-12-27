# Chessio M4.1 Phase 3 — Production Performance Report

**Environment:** Google Chrome `159.0.8154.113`, Node.js `v24.14.0`, Windows 11  
**Benchmark Script:** [`tests/human-mode/bench_phase3_chrome_perf.js`](tests/human-mode/bench_phase3_chrome_perf.js)  
**Comparison Reference:** [`chessio-human-mode-lab/data/phase21/full_pipeline_performance.json`](file:///C:/Users/bham0/Downloads/chessio-human-mode-lab/data/phase21/full_pipeline_performance.json) (`N = 100` in Node lab Stockfish)

---

## 1. Integrated Chrome 159 End-to-End Human Mode Timing (`N = 30`, 20 FENs × Elos `480..2320` × All 6 Styles)

All runs executed asynchronously in real Google Chrome through `chrome.runtime.sendMessage` -> `background.js` -> `offscreen.js` (Stockfish 18 Lite WASM) -> `ENGINE_RESULT` -> `window.__chessio.human.selectHumanMove` (complete Stage-1 + Stage-2 pipeline):

| Stage / Metric | Mean (ms) | Median (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|---:|
| **Stockfish WASM + MV3 IPC (`stockfishWasmIpcMs`)** | 199.13 | 190.50 | 414.90 | 484.70 | 484.70 |
| **Human JS Selection Total (`humanSelectJsMs`)** | 7.53 | 7.40 | 15.30 | 16.80 | 16.80 |
| ├─ Stage 1 Candidate + 1-ply Fast Eval (`stage1CandGenMs`) | 6.77 | 7.10 | 12.20 | 15.30 | 15.30 |
| └─ Stage 2 Style + Continuous Elo Softmax (`stage2ModelAndStyleMs`) | 0.073 | 0.10 | 0.20 | 0.20 | 0.20 |
| **Total Wall-Clock E2E (`totalWallMs`)** | **206.66** | **201.30** | **424.80** | **498.30** | **498.30** |
| **No-Stockfish JS-1ply Fallback (`noSfFallbackJsMs`)** | 6.72 | 7.00 | 12.20 | 13.30 | 13.30 |

---

## 2. Reliability, Memory & Legality Metrics

| Metric | Production Chrome 159 (`N = 30`) | Phase 2.1 Lab Baseline (`N = 100`) |
|---|---|---|
| **Complete MultiPV Success Rate** | **100.0%** (`30/30`) | **100.0%** (`100/100`) |
| **Partial / Timed-Out Results** | **0** (`0.0%`) | **0** (`0.0%`) |
| **Adaptive Rescues Triggered** | **0** (`0.0%`) | **0** (`0.0%`) |
| **Verified Legal Move Output** | **30 / 30 (`100%`)** | **100 / 100 (`100%`)** |
| **Total JS E2E Mean / p95 (excluding Stockfish)** | **7.53 ms / 15.30 ms** | **7.50 ms / 12.52 ms** |
| **No-SF Fallback JS Mean / p95** | **6.72 ms / 12.20 ms** | **7.36 ms / 12.84 ms** |
| **Extension Tab V8 Heap** | `3.0 MB -> 7.5 MB` (`+4,693.6 KB` across 30 runs incl. benchmark harness) | — |
| **Offscreen V8 Heap After 30 WASM Searches** | `7.5 MB` | — |
| **Harness Node Process RSS** | `55.3 MB` | `150.6 MB` |

*(Note: During initial benchmark validation, a forced-check position `8/5pk1/6p1/3P3p/2R5/4P2P/5PP1/3r2K1 w - - 0 38` exposed a bug in the benchmark script itself hardcoding `expectedMultiPV = 5` on a position with only `1` legal move (`Kh2`), triggering rescue recovery cleanly in `69–103 ms`. Production `content.js` already clamps `expectedMultiPV = Math.min(5, Math.max(1, legalMovesCount))`; updating the benchmark to use that identical legal-move clamp resulted in `100.0%` first-pass completion and `0` unnecessary rescues.)*

---

## 3. Conclusion

Production Chrome V8 + MV3 IPC overhead over the Phase 2.1 lab runtime is effectively negligible (`7.53 ms` vs `7.50 ms` JS mean latency), while Chrome's real WASM MultiPV-5 Stockfish 18 completion averages `199.13 ms` (`median 190.50 ms`, `max 484.70 ms`), well under interactive responsiveness thresholds with `100%` MultiPV completeness and bounded memory usage (`7.5 MB` offscreen heap).
