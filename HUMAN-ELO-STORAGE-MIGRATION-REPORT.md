# Chessio Human Elo Storage Migration Report

**File Modified:** `src/core/storage.js`  
**Schema Strategy:** Schema version preserved at `SCHEMA_VERSION = 2` (retaining full backward compatibility with existing M11.4.6 storage tests) while replacing deprecated `humanSkill` and `humanCustomRating` fields with canonical `humanElo` (`400..2400`, default `1200`) and stripping legacy fields during idempotent migration.

---

## 1. Constants & Schema Changes

- Removed from `DEFAULTS`: `humanSkill`, `humanCustomRating`.
- Added/exported constants:
  - `MIN_HUMAN_ELO = 400`
  - `MAX_HUMAN_ELO = 2400`
  - `DEFAULT_HUMAN_ELO = 1200`
  - `LEGACY_SKILL_ELO_MAP = { beginner: 600, intermediate: 1000, advanced: 1400, expert: 1800 }`
- Default Human preferences:
  - `DEFAULTS.humanElo = 1200`
  - `DEFAULTS.humanStyle = 'balanced'`
  - `VALID_HUMAN_STYLES = ['balanced', 'aggressive', 'defensive', 'positional', 'tactical', 'risky']`

---

## 2. Deterministic Migration Rules (`migrateHumanEloFromLegacy(raw)`)

Applied inside `migrateSettings(raw)` and sanitized by `validateSettings(raw)`:

1. **Already Migrated (`raw.humanElo` present):**
   - If finite numeric, round and clamp to `[400, 2400]`. Otherwise fall back to `1200`.
   - Prioritized over any leftover legacy keys to guarantee strict idempotence.
2. **Legacy Custom (`raw.humanSkill === 'custom'`):**
   - Uses finite numeric `raw.humanCustomRating`, rounded and clamped to `[400, 2400]`; defaults to `1200` if invalid/missing.
3. **Legacy Presets (`raw.humanSkill`):**
   - `'beginner'` -> `600`
   - `'intermediate'` -> `1000`
   - `'advanced'` -> `1400`
   - `'expert'` -> `1800`
4. **Partial Legacy (`humanCustomRating` present without `humanSkill`):**
   - Preserves numeric `raw.humanCustomRating` rounded & clamped to `[400, 2400]`.
5. **Fresh / Corrupt / Invalid Storage:**
   - Missing, null, non-numeric, or unparseable values resolve safely to `1200`.
6. **Legacy Key Cleanup & Write-Back on `load()`:**
   - `migrateSettings(raw)` deletes `humanSkill` and `humanCustomRating`.
   - When `storage.load()` detects that `raw.humanElo !== currentSettings.humanElo` (covering missing `humanElo`, clamped out-of-range values, or corrupt non-numeric payloads) OR detects either legacy key (`humanSkill`, `humanCustomRating`), it immediately calls `persistNow(currentSettings)` so the repaired canonical object persists cleanly back to `chrome.storage.local` and `localStorage` fallback.

---

## 3. Verified Migration Matrix (`tests/human-mode/test_phase3_human_mode.js`)

| Legacy / Input Record | Resulting `humanElo` | Legacy Keys Stripped | Clean Write-Back to Storage | Other Preferences Preserved |
|---|---|---|---|---|
| `{}` (Fresh Install) | `1200` | Yes | N/A (clean default) | Yes (`engineMode: 'engine'`) |
| `{ humanSkill: 'beginner', theme: 'midnight' }` | `600` | Yes | Yes | Yes |
| `{ humanSkill: 'intermediate' }` | `1000` | Yes | Yes | Yes |
| `{ humanSkill: 'advanced' }` | `1400` | Yes | Yes | Yes |
| `{ humanSkill: 'expert' }` | `1800` | Yes | Yes | Yes |
| `{ humanSkill: 'custom', humanCustomRating: 2000, humanStyle: 'aggressive' }` | `2000` | Yes | Yes | Yes (`humanStyle: 'aggressive'`) |
| `{ schemaVersion: 1, humanCustomRating: 1850 }` | `1850` | Yes | Yes | Yes |
| `{ humanSkill: 'custom', humanCustomRating: 9999 }` | `2400` (clamped) | Yes | Yes | Yes |
| `{ humanSkill: 'custom', humanCustomRating: 120 }` | `400` (clamped) | Yes | Yes | Yes |
| `{ humanElo: 1473, humanSkill: 'beginner', humanCustomRating: 600 }` | `1473` (idempotent) | Yes | Yes | Yes |
| `{ humanElo: 'bad_val' }` / `{ humanElo: null }` | `1200` | Yes | Yes | Yes (`bad_val` healed in storage) |
| `{ humanSkill: 'custom', humanCustomRating: 2000, theme: 'midnight-slate', opacity: 0.77, playerColor: 'black', neuralModelVersion: 'v2c' }` | `2000` | Yes | Yes | All unrelated fields preserved |

All assertions passed with strict equality under `validateSettings(validateSettings(x))` idempotence checks.
