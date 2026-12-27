// =============================================================================
// engines/neural-v2-search/search-time-manager.js — Search Limits & Budgets
// =============================================================================

(function (global) {
  'use strict';

  const isNode = typeof module !== 'undefined' && module.exports && typeof require === 'function';
  const utils = isNode ? require('./search-utils') : (global.__chessio && global.__chessio.neuralSearchUtilsV2);
  if (!utils) {
    throw new Error('search-utils.js must be loaded before search-time-manager.js');
  }

  const { nowMs, MAX_SEARCH_PLY } = utils;

  function createTimeManager(options = {}) {
    const tStart = nowMs();
    const requestedDepth = Math.max(1, Math.min(20, Math.floor(Number(options.maxDepth ?? options.searchDepth ?? 4))));
    const quiescenceDepth = Math.max(0, Math.min(8, Math.floor(Number(options.quiescenceDepth ?? 2))));
    const maxNodes = (options.nodeLimit == null || !Number.isFinite(Number(options.nodeLimit)))
      ? 250000
      : Math.max(1, Math.floor(Number(options.nodeLimit)));
    const maxTimeMs = (options.maxTimeMs == null || !Number.isFinite(Number(options.maxTimeMs)))
      ? 0
      : Math.max(0, Number(options.maxTimeMs));
    const maxPly = Math.max(8, Math.min(MAX_SEARCH_PLY, Math.floor(Number(options.maxPly ?? MAX_SEARCH_PLY))));
    const shouldAbortFn = typeof options.shouldAbort === 'function' ? options.shouldAbort : null;

    const CHECK_MASK = 63;

    let nodes = 0;
    let completedDepth = 0;
    let maxSelectiveDepth = 0;
    let stopped = false;
    let stoppedReason = null; // 'completed' | 'node_limit' | 'time_limit' | 'aborted'
    let aborted = false;
    let nodeLimitHit = false;
    let timeLimitHit = false;

    function elapsedMs() {
      return nowMs() - tStart;
    }

    function recordPly(ply) {
      if (ply > maxSelectiveDepth) maxSelectiveDepth = ply;
    }

    function shouldStop() {
      if (stopped) return true;
      if (nodes >= maxNodes) {
        stopped = true;
        nodeLimitHit = true;
        stoppedReason = 'node_limit';
        return true;
      }
      if ((nodes & CHECK_MASK) === 0 || nodes <= 8) {
        if (shouldAbortFn && shouldAbortFn()) {
          stopped = true;
          aborted = true;
          stoppedReason = 'aborted';
          return true;
        }
        if (maxTimeMs > 0 && elapsedMs() >= maxTimeMs) {
          stopped = true;
          timeLimitHit = true;
          stoppedReason = 'time_limit';
          return true;
        }
      }
      return false;
    }

    function checkTimeOrAbortImmediate() {
      if (stopped) return true;
      if (nodes >= maxNodes) {
        stopped = true;
        nodeLimitHit = true;
        stoppedReason = 'node_limit';
        return true;
      }
      if (shouldAbortFn && shouldAbortFn()) {
        stopped = true;
        aborted = true;
        stoppedReason = 'aborted';
        return true;
      }
      if (maxTimeMs > 0 && elapsedMs() >= maxTimeMs) {
        stopped = true;
        timeLimitHit = true;
        stoppedReason = 'time_limit';
        return true;
      }
      return false;
    }

    function incNodes() {
      nodes += 1;
      return shouldStop();
    }

    function canStartIteration(nextDepth) {
      if (stopped) return false;
      if (nextDepth > requestedDepth) return false;
      if (checkTimeOrAbortImmediate()) return false;
      if (nextDepth > 1) {
        // Reserve thin margin so deeper iteration is skipped cleanly when budget nearly exhausted
        if (maxTimeMs > 0 && elapsedMs() >= maxTimeMs * 0.88) {
          stoppedReason = stoppedReason || 'time_limit';
          return false;
        }
        if (nodes >= maxNodes * 0.92) {
          stoppedReason = stoppedReason || 'node_limit';
          return false;
        }
      }
      return true;
    }

    function markIterationComplete(depth) {
      completedDepth = Math.max(completedDepth, depth);
      if (depth >= requestedDepth && !stopped) {
        stoppedReason = 'completed';
      }
    }

    function forceAbort(reason = 'aborted') {
      stopped = true;
      aborted = true;
      stoppedReason = reason;
    }

    function getSummary() {
      return {
        requestedDepth,
        completedDepth,
        maxSelectiveDepth,
        quiescenceDepth,
        nodes,
        maxNodes,
        maxTimeMs,
        elapsedMs: Math.round(elapsedMs() * 1000) / 1000,
        stopped,
        stoppedReason: stoppedReason || (completedDepth > 0 ? 'completed' : 'incomplete'),
        aborted,
        nodeLimitHit,
        timeLimitHit,
      };
    }

    return {
      requestedDepth,
      quiescenceDepth,
      maxNodes,
      maxTimeMs,
      maxPly,
      incNodes,
      shouldStop,
      checkTimeOrAbortImmediate,
      canStartIteration,
      markIterationComplete,
      recordPly,
      forceAbort,
      elapsedMs,
      getNodes: () => nodes,
      getCompletedDepth: () => completedDepth,
      getMaxSelectiveDepth: () => maxSelectiveDepth,
      isStopped: () => stopped,
      isAborted: () => aborted,
      isNodeLimitHit: () => nodeLimitHit,
      isTimeLimitHit: () => timeLimitHit,
      getSummary,
    };
  }

  const api = {
    createTimeManager,
  };

  if (isNode) {
    module.exports = api;
  }
  const ns = (global.__chessio = global.__chessio || { modules: {} });
  ns.neuralTimeManagerV2 = api;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis);
