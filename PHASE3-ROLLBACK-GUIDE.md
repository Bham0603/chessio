# Chessio M4.1 Phase 3 — Rollback & Recovery Guide

**Target Repository:** `C:\Users\bham0\Downloads\chessio-v1.0` (`dev` branch)  
**Pre-Integration Backup Location:** `C:\Users\bham0\Downloads\chessio-human-mode-lab\data\phase3\pre_integration_backup\`  
**Pre-Integration Manifest:** `C:\Users\bham0\Downloads\chessio-human-mode-lab\data\phase3\PRE-INTEGRATION-MANIFEST.json`  
**Post-Integration Manifest:** [`PHASE3-PRODUCTION-INTEGRITY-MANIFEST.json`](PHASE3-PRODUCTION-INTEGRITY-MANIFEST.json)

---

## 1. Important Git Preservation Notice

Because `dev` intentionally holds uncommitted M11 (Neural Mode / QA) changes alongside Phase 3 edits:
- **NEVER run `git checkout -- .`, `git reset --hard`, or `git clean -fd`** — those commands would destroy uncommitted M11 work!
- Instead, restore **ONLY** the 7 Phase 3–modified files from `pre_integration_backup` and remove the Phase 3–added directories.

---

## 2. Exact Targeted Rollback Procedure (PowerShell)

Run inside `C:\Users\bham0\Downloads\chessio-v1.0`:

```powershell
$backup = 'C:\Users\bham0\Downloads\chessio-human-mode-lab\data\phase3\pre_integration_backup'

# 1. Restore the exact 7 pre-Phase-3 modified files
Copy-Item -Force "$backup\manifest.json"              '.\manifest.json'
Copy-Item -Force "$backup\background.js"              '.\background.js'
Copy-Item -Force "$backup\offscreen.js"               '.\offscreen.js'
Copy-Item -Force "$backup\content.js"                 '.\content.js'
Copy-Item -Force "$backup\styles.css"                 '.\styles.css'
Copy-Item -Force "$backup\src\core\storage.js"        '.\src\core\storage.js'
Copy-Item -Force "$backup\src\engine\human-mode.js"   '.\src\engine\human-mode.js'

# 2. Remove the bundled Phase 3 runtime directory and Phase 3 test/doc artifacts
Remove-Item -Recurse -Force '.\src\engine\human' -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force '.\tests\human-mode' -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force '.\M41-PHASE3-SCREENSHOTS' -ErrorAction SilentlyContinue
Remove-Item -Force '.\M41-PHASE3-INTEGRATION-REPORT.md',
  '.\HUMAN-ELO-STORAGE-MIGRATION-REPORT.md',
  '.\STOCKFISH-MULTIPV-PRODUCTION-REPORT.md',
  '.\PRODUCTION-PERFORMANCE-REPORT.md',
  '.\HUMAN-MODE-REGRESSION-REPORT.md',
  '.\LIVE-CHROME-VERIFICATION-REPORT.md',
  '.\PHASE3-PRODUCTION-INTEGRITY-MANIFEST.json',
  '.\PHASE3-ROLLBACK-GUIDE.md' -ErrorAction SilentlyContinue
```

---

## 3. Rollback Verification Checks

1. Verify every restored file's SHA-256 matches `productionFilesBefore` inside `C:\Users\bham0\Downloads\chessio-human-mode-lab\data\phase3\PRE-INTEGRATION-MANIFEST.json`:
   - `manifest.json`: `0d545506e3b49d58685fc84d3aad2fe057ddcd60ad2622b3f8cc0c35dacd382a`
   - `background.js`: `dfc07d5101374970acdae2aeab1b6da71c889b55796c98799840122d3e8f18fb`
   - `offscreen.js`: `8f5b073d5145609f5f663fcb5d284463e05c3abfef63ee4a6c3a3213606460f0`
   - `content.js`: `8eaa396b5256c59106c7a669a76b5cf03daa7f453f5ae6ffd552e925eb0b2727`
   - `styles.css`: `c2e6490801426300a9051cf3dd4c4053d03b2a500d62773f2ce6187821a5850b`
   - `src/core/storage.js`: `8ee97587377ab5546af72e4253823612194cd2d42b0015c14491b89398027c4c`
   - `src/engine/human-mode.js`: `c77f81861ba267449b3b171fc6b64726cb80e5ce68fe9c4734e4d196a937e4c2`
2. Reload unpacked extension in Chrome and run `tests/neural-runtime/` Node + Chrome suites to confirm clean return to M11.4.7 baseline.

*(Note: After rollback, any user `chrome.storage.local` record storing `humanElo` from Phase 3 will fall back to pre-Phase-3 defaults unless re-configured.)*
