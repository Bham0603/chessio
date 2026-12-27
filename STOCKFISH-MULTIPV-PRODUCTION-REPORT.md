# Stockfish Complete-First MultiPV-5 Production Report

**Files Modified:** `offscreen.js`, `background.js`, `content.js`  
**Scope Isolation:** Complete-iteration-first buffering, lowered `250ms` movetime floor, and single bounded rescue apply **exclusively** when `completeFirst === true` (used only by Human Mode requests). Engine Mode (`multiPV=1..5`, `completeFirst=false`) and Neural Mode (`offscreen-neural.js`) remain completely unchanged.

---

## 1. Root Cause Fixed from Legacy Offscreen Streaming

In standard UCI streaming, Stockfish `info depth D multipv K ...` lines overwrite `pvLines[K]` as depths increase. Under time cutoffs (`go ... movetime 900`), Stockfish may reach slots `1..2` at depth `D` while slots `3..5` remain from depth `D - 1` (mixed-depth contamination) or emit `< 5` lines if depth `1` was cutoff-interrupted.

Phase 3 implements the exact Phase 2.1 **Complete-Iteration-First + Single Bounded Rescue** protocol directly inside `offscreen.js`:

1. **Per-Depth Buffering (`pvLinesByDepth`):**
   - When `activeSearch.completeFirst` is true and `parsed.depth > 0`, lines store cleanly inside `pvLinesByDepth[parsed.depth][mpv]`.
2. **Deepest Complete Iteration Selection (`selectCompleteIteration`):**
   - Iterates seen depths from highest to lowest (`depthsDesc`).
   - Returns the deepest depth `d` that holds `>= expectedMin` distinct legal root moves (`expectedMin = Math.min(multiPV, Math.max(1, legalMovesCount))`), normalizing scores to White-positive centipawns/mate without ever mixing lines from two different depths (`droppedPartialDepth` records discarded deeper partial iteration `D_max` if `d < D_max`).
3. **Single Bounded Adaptive Rescue:**
   - Only triggers when `!sel.isComplete && !finished._rescueTried && !sameTabQueued && bestMove && bestMove !== '(none)' && expectedMin > 1 && finished.rescueDepth > 0`.
   - Re-dispatches at most **once** at bounded `depth <= 12`, `movetimeMs = 900`, preserving `prevByDepth` merged cleanly by depth (`mergeDepthMaps`).
   - Never loops or hangs if Stockfish still yields fewer than `expectedMin` lines after rescue (`_rescueTried = true` emits partial lines immediately with `isCompleteMultiPV = false`).
4. **Adaptive Search Parameters (`getRecommendedSearchConfig(elo, { latencyProfile: 'fast_complete' })`):**
   - `depthCap = Math.round(11 + 3 * u)` (`11` at Elo 400 -> `14` at Elo 2400)
   - `targetMultiPV = 5`, `movetimeMs = 900`, `completeFirst = true`, `rescueDepth = 12`, `rescueMovetimeMs = 900`
   - `content.js` clamps `expectedMultiPV = Math.min(5, Math.max(1, legalMovesCount))` so forced-check/endgame positions with `< 5` legal moves are recognized as complete cleanly without spurious rescues.
   - `offscreen.js` `goMovetime` lower clamp adjusted from `500ms` to `250ms` (max `30000ms`), enabling exact `900ms` bounds.
5. **Cache Isolation Guard (`content.js`):**
   - `analyzeCurrentPosition` refuses partial Engine Mode `evalCache` hits in Human Mode unless `hit.result.lines.length >= expectedMultiPV && hit.result.isCompleteMultiPV !== false`.

---

## 2. Production Verification Evidence

### A. Offscreen MV3 State-Machine Tests (`tests/human-mode/test_phase3_human_mode.js`)
- **Complete D14 + Partial D16 cutoff:** Rejected incomplete D16 slots (`droppedPartialDepth: 16`) and returned 5 pure D14 lines (`isCompleteMultiPV: true`, `rescueUsed: false`).
- **Incomplete first pass (`2` lines) -> Single Bounded Rescue (`D12` / `900ms`):** Issued exact `go depth 12 movetime 900` once and recovered `5/5` complete lines (`rescueUsed: true`, `isCompleteMultiPV: true`).
- **Bounded No-Hang Guarantee:** When simulated rescue also emitted only 2 lines, search terminated immediately after 1 rescue with `rescueUsed: true`, `isCompleteMultiPV: false` (never hanging).

### B. Live Google Chrome 159 + Stockfish 18 Lite WASM E2E (`bench_phase3_chrome_perf.js`)
- Across **30 live Chrome WASM runs** spanning 20 diverse FENs (opening, middlegame, tactical Kiwipete, sparse endgames, forced check `8/5pk1/6p1/3P3p/2R5/4P2P/5PP1/3r2K1 w - - 0 38`) across Elos `[480, 1200, 1600, 2000, 2320]`:
  - **Complete MultiPV Rate:** **100.0% (`30/30`)**
  - **Timeouts / Partial Returns:** **0**
  - **Rescues Required:** **0**
  - **Dedicated Kiwipete D13 MultiPV-5 Roundtrip (`test_phase3_chrome_live.js`):** `5/5` lines all at depth `13` in **330.4 ms** (`rescueUsed: false`, `isCompleteMultiPV: true`).
