// =============================================================================
// src/core/sound.js — Subtle Web Audio Synthesizer & Panel Notifications
// =============================================================================
// Generates lightweight, dependency-free audio cues via Web Audio API and
// renders restrained smoked-glass toast alerts inside the Shadow DOM.
// Reads centralized settings from window.__chessio.storage as single source of truth.
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  let audioCtx = null;

  function getSettings() {
    if (ns.storage && typeof ns.storage.get === 'function') {
      return ns.storage.get();
    }
    return { soundEnabled: false, soundVolume: 0.35, notificationsEnabled: true };
  }

  function getContext() {
    if (audioCtx) return audioCtx;
    const Ctx = global.AudioContext || global.webkitAudioContext;
    if (!Ctx) return null;
    try {
      audioCtx = new Ctx();
    } catch (_) {
      return null;
    }
    return audioCtx;
  }

  function scheduleTone(ctx, freq, durationMs, volume, type, delaySec) {
    try {
      const now = ctx.currentTime + delaySec;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);

      const safeVol = Math.min(0.45, Math.max(0, volume * 0.45));
      if (safeVol <= 0) return;

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(safeVol, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + durationMs / 1000);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + durationMs / 1000 + 0.02);
    } catch (_) {
      // Ignore AudioContext scheduling errors
    }
  }

  function playTone(freq, durationMs, volume, type = 'sine', delaySec = 0) {
    if (typeof volume !== 'number' || volume <= 0) return;
    const ctx = getContext();
    if (!ctx) return;

    try {
      if (ctx.state === 'suspended') {
        ctx.resume()
          .then(() => scheduleTone(ctx, freq, durationMs, volume, type, delaySec))
          .catch(() => {});
      } else {
        scheduleTone(ctx, freq, durationMs, volume, type, delaySec);
      }
    } catch (_) {
      // Autoplay restriction before user gesture must fail silently
    }
  }

  function playCue(kind, overrideSettings = null, forcePreview = false) {
    const settings = overrideSettings || getSettings();
    if (!forcePreview && (!settings || !settings.soundEnabled)) return false;
    const scope = (settings && settings.soundScope) || 'all';
    if (!forcePreview) {
      if (scope === 'results' && kind !== 'ready' && kind !== 'result') return false;
      if (scope === 'actions' && kind !== 'toggle' && kind !== 'notify') return false;
    }
    const vol = settings && typeof settings.soundVolume === 'number' ? settings.soundVolume : 0.35;
    if (vol <= 0) return false;

    switch (kind) {
      case 'ready':
        playTone(523.25, 90, vol, 'sine', 0);
        playTone(659.25, 110, vol, 'sine', 0.07);
        return true;
      case 'result':
        playTone(440, 70, vol * 0.85, 'triangle', 0);
        return true;
      case 'toggle':
        playTone(587.33, 60, vol * 0.8, 'sine', 0);
        return true;
      case 'notify':
        playTone(493.88, 70, vol * 0.75, 'sine', 0);
        return true;
      default:
        return false;
    }
  }

  let toastTimer = null;

  function hideToast(shadowRoot) {
    clearTimeout(toastTimer);
    if (!shadowRoot) return;
    const toast = shadowRoot.getElementById('ca-toast');
    if (toast) {
      toast.classList.remove('ca-toast-visible');
    }
  }

  function showToast(shadowRoot, message, overrideEnabled = null) {
    if (!shadowRoot) return false;
    const enabled = overrideEnabled !== null ? !!overrideEnabled : !!getSettings().notificationsEnabled;
    if (!enabled) {
      hideToast(shadowRoot);
      return false;
    }
    const toast = shadowRoot.getElementById('ca-toast');
    if (!toast) return false;

    toast.textContent = message;
    toast.classList.add('ca-toast-visible');

    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('ca-toast-visible');
    }, 1800);
    return true;
  }

  ns.sound = {
    playCue,
    showToast,
    hideToast,
  };
})(typeof window !== 'undefined' ? window : globalThis);
