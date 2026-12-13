// =============================================================================
// src/ui/shortcuts.js — Configurable Keyboard Shortcuts with Focus Protection
// =============================================================================
// Handles global shortcut dispatch while automatically suppressing triggers
// when the user is typing inside inputs, textareas, selects, or contentEditable
// elements (including across Shadow DOM boundaries).
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta']);

  /**
   * Normalize a KeyboardEvent into a canonical string like "Ctrl+Shift+A".
   */
  function eventToCombo(e) {
    if (!e || MODIFIER_KEYS.has(e.key)) return null;

    const parts = [];
    if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');

    let key = e.key || '';
    if (key.length === 1) {
      key = key.toUpperCase();
    } else if (key === ' ') {
      key = 'Space';
    }
    if (!key) return null;

    parts.push(key);
    return parts.join('+');
  }

  /**
   * Normalize a user-provided combo string into canonical order (Ctrl+Alt+Shift+Key).
   */
  function normalizeCombo(combo) {
    if (typeof combo !== 'string') return '';
    const tokens = combo
      .split('+')
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length === 0) return '';

    let hasCtrl = false;
    let hasAlt = false;
    let hasShift = false;
    let mainKey = '';

    for (const token of tokens) {
      const lower = token.toLowerCase();
      if (lower === 'ctrl' || lower === 'control' || lower === 'cmd' || lower === 'meta') {
        hasCtrl = true;
      } else if (lower === 'alt' || lower === 'option') {
        hasAlt = true;
      } else if (lower === 'shift') {
        hasShift = true;
      } else {
        mainKey = token.length === 1 ? token.toUpperCase() : token;
      }
    }

    if (!mainKey) return '';
    const out = [];
    if (hasCtrl) out.push('Ctrl');
    if (hasAlt) out.push('Alt');
    if (hasShift) out.push('Shift');
    out.push(mainKey);
    return out.join('+');
  }

  /**
   * Detect if keyboard focus is inside an editable field (light or shadow DOM).
   */
  function isTypingTarget(e) {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    for (const node of path) {
      if (!node || !node.tagName) continue;
      const tag = node.tagName.toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        return true;
      }
      if (node.isContentEditable) {
        return true;
      }
    }
    return false;
  }

  function createShortcutManager(getBindings, handlers) {
    let capturing = false;

    function setCapturing(active) {
      capturing = !!active;
    }

    function onKeyDown(e) {
      if (capturing) return;
      if (isTypingTarget(e)) return;

      const pressed = eventToCombo(e);
      if (!pressed) return;

      const bindings = getBindings();
      if (!bindings) return;

      for (const [action, combo] of Object.entries(bindings)) {
        if (combo && normalizeCombo(combo) === pressed && typeof handlers[action] === 'function') {
          e.preventDefault();
          handlers[action]();
          return;
        }
      }
    }

    document.addEventListener('keydown', onKeyDown);

    return {
      setCapturing,
      destroy: () => document.removeEventListener('keydown', onKeyDown),
    };
  }

  function findConflict(bindings, targetAction, combo) {
    const norm = normalizeCombo(combo);
    if (!norm || !bindings || typeof bindings !== 'object') return null;
    for (const [action, existing] of Object.entries(bindings)) {
      if (action !== targetAction && normalizeCombo(existing) === norm) {
        return action;
      }
    }
    return null;
  }

  ns.shortcuts = {
    eventToCombo,
    normalizeCombo,
    isTypingTarget,
    findConflict,
    createShortcutManager,
  };
})(typeof window !== 'undefined' ? window : globalThis);
