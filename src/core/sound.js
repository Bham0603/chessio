// =============================================================================
// src/core/sound.js — Subtle Web Audio Synthesizer & Panel Notifications
// =============================================================================
// Generates lightweight, dependency-free audio cues via Web Audio API and
// renders restrained smoked-glass toast alerts inside the Shadow DOM.
// =============================================================================

(function (global) {
  'use strict';

  const ns = (global.__chessio = global.__chessio || { modules: {} });

  let audioCtx = null;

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

  function playTone(freq, durationMs, volume, type = 'sine', delaySec = 0) {
    const ctx = getContext();
    if (!ctx) return;

    try {
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      const now = ctx.currentTime + delaySec;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);

      const safeVol = Math.max(0.01, Math.min(0.5, volume * 0.3));
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(safeVol, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + durationMs / 1000);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + durationMs / 1000 + 0.02);
    } catch (_) {
      // Audio playback before user gesture or restricted context must fail silently
    }
  }

  function playCue(kind, settings) {
    if (!settings || !settings.soundEnabled) return;
    const vol = typeof settings.soundVolume === 'number' ? settings.soundVolume : 0.35;
    if (vol <= 0) return;

    switch (kind) {
      case 'ready':
        playTone(523.25, 90, vol, 'sine', 0);
        playTone(659.25, 110, vol, 'sine', 0.07);
        break;
      case 'result':
        playTone(440, 70, vol * 0.85, 'triangle', 0);
        break;
      case 'toggle':
        playTone(587.33, 55, vol * 0.7, 'sine', 0);
        break;
      case 'notify':
        playTone(493.88, 70, vol * 0.65, 'sine', 0);
        break;
    }
  }

  let toastTimer = null;

  function showToast(shadowRoot, message, enabled = true) {
    if (!shadowRoot || !enabled) return;
    const toast = shadowRoot.getElementById('ca-toast');
    if (!toast) return;

    toast.textContent = message;
    toast.classList.add('ca-toast-visible');

    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('ca-toast-visible');
    }, 1800);
  }

  ns.sound = {
    playCue,
    showToast,
  };
})(typeof window !== 'undefined' ? window : globalThis);
