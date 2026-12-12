// =============================================================================
// src/core/namespace.js — Shared Classic-Script Namespace (No-Build MV3)
// =============================================================================
// Establishes the internal window.__chessio namespace shared across ordered
// content scripts declared in manifest.json without exposing ES module files
// in web_accessible_resources.
// =============================================================================

(function (global) {
  'use strict';

  if (!global.__chessio) {
    global.__chessio = {
      version: '2.0.0',
      modules: {},
    };
  }
})(typeof window !== 'undefined' ? window : globalThis);
