// =============================================================================
// background.js — Service Worker (Manifest V3)
// =============================================================================
// Message router between chess tabs (content scripts) and the hidden
// offscreen document (Stockfish WASM worker + isolated Neural Worker).
// Supports strict per-tab routing, sender validation, and requestId
// correlation so multiple open tabs never overwrite or leak into each other.
// =============================================================================

const NEURAL_SOURCE = 'chessio-neural';
const NEURAL_INBOUND_TYPES = new Set([
  'PING_NEURAL',
  'INIT_NEURAL',
  'ANALYZE_NEURAL',
  'STOP_NEURAL',
  'RESTART_NEURAL',
]);
const NEURAL_OUTBOUND_TYPES = new Set([
  'NEURAL_READY',
  'NEURAL_RESULT',
  'NEURAL_ERROR',
]);
const NEURAL_ACK_STATUS = {
  PING_NEURAL: 'neural_ping_forwarded',
  INIT_NEURAL: 'neural_initializing',
  ANALYZE_NEURAL: 'neural_analysis_started',
  STOP_NEURAL: 'neural_stopped',
  RESTART_NEURAL: 'neural_restarting',
};
const MAX_TRACKED_NEURAL_KEYS = 512;
const MAX_TRACKED_CLOSED_TABS = 256;

let offscreenDocumentCreated = false;
let ensuringOffscreenPromise = null;
let offscreenSettlePromise = null;
let lastOffscreenError = null;
let neuralForwardChain = Promise.resolve();

// Defensive service-worker state for closed-tab race protection and duplicate terminal drops
const closedNeuralTabs = new Set();
const deliveredNeuralTerminal = new Set();

function trackBoundedSet(set, key, maxSize) {
  if (set.has(key)) set.delete(key);
  set.add(key);
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
}

function isValidTabId(tabId) {
  return typeof tabId === 'number' && Number.isInteger(tabId) && tabId >= 0;
}

function isValidRequestId(reqId) {
  return (
    reqId === undefined ||
    reqId === null ||
    typeof reqId === 'string' ||
    (typeof reqId === 'number' && Number.isFinite(reqId))
  );
}

function normalizeRequestId(reqId) {
  return reqId !== undefined && reqId !== null && reqId !== '' ? reqId : null;
}

function isOwnExtensionUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'chrome-extension:') return false;
    if (chrome?.runtime?.id) {
      return parsed.host === chrome.runtime.id;
    }
    return true;
  } catch (_) {
    return false;
  }
}

function isTrustedExtensionSender(sender) {
  if (!sender || typeof sender !== 'object') return false;
  if (sender.id && chrome?.runtime?.id && sender.id !== chrome.runtime.id) {
    return false;
  }
  if (sender.url && !isOwnExtensionUrl(sender.url)) {
    return false;
  }
  return true;
}

function sanitizeNeuralText(rawText) {
  const str = rawText instanceof Error ? rawText.message : String(rawText || 'Unknown neural error');
  return str
    .replace(/chrome-extension:\/\/[^\s"')]+/gi, '[extension-asset]')
    .replace(/\/?engine\/neural(?:-v2)?\/[^\s"')]+/gi, '[neural-asset]');
}

async function ensureOffscreenDocument() {
  if (offscreenDocumentCreated) return true;
  if (ensuringOffscreenPromise) return ensuringOffscreenPromise;

  ensuringOffscreenPromise = (async () => {
    lastOffscreenError = null;

    try {
      const existingContexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
      });
      if (existingContexts && existingContexts.length > 0) {
        offscreenDocumentCreated = true;
        return true;
      }
    } catch (e) {
      // getContexts may not be available in older Chrome; fall through
    }

    if (!chrome?.offscreen || typeof chrome.offscreen.createDocument !== 'function') {
      lastOffscreenError = 'chrome.offscreen.createDocument API unavailable';
      console.error('[Chessio] Failed to create offscreen document:', lastOffscreenError);
      return false;
    }

    let newlyCreated = false;
    try {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['WORKERS'],
        justification: 'Run Stockfish WASM engine in a Web Worker for chess analysis',
      });
      newlyCreated = true;
    } catch (e) {
      if (!e?.message?.includes('single offscreen')) {
        lastOffscreenError = e?.message || String(e || 'Failed to create offscreen document');
        console.error('[Chessio] Failed to create offscreen document:', e);
        return false;
      }
    }

    offscreenDocumentCreated = true;
    if (newlyCreated && !offscreenSettlePromise) {
      offscreenSettlePromise = new Promise((resolve) => {
        setTimeout(() => {
          offscreenSettlePromise = null;
          resolve();
        }, 50);
      });
    }
    console.log('[Chessio] Offscreen document created.');
    return true;
  })();

  try {
    return await ensuringOffscreenPromise;
  } finally {
    ensuringOffscreenPromise = null;
  }
}

function sendToOffscreen(msg, retriesLeft = 5, onFailure = null) {
  try {
    chrome.runtime.sendMessage(msg, () => {
      if (chrome.runtime.lastError) {
        if (retriesLeft > 0) {
          setTimeout(() => sendToOffscreen(msg, retriesLeft - 1, onFailure), 350);
        } else {
          const errMsg = chrome.runtime.lastError.message || 'Could not reach offscreen document';
          console.error('[Chessio] Could not reach offscreen document:', errMsg);
          if (typeof onFailure === 'function') {
            onFailure(errMsg);
          }
        }
      }
    });
  } catch (err) {
    const errMsg = err?.message || String(err || 'Could not send to offscreen document');
    console.error('[Chessio] Could not reach offscreen document:', errMsg);
    if (typeof onFailure === 'function') {
      onFailure(errMsg);
    }
  }
}

function sendToTabOrBroadcast(tabId, msg) {
  if (typeof tabId === 'number') {
    chrome.tabs.sendMessage(tabId, msg, () => {
      void chrome.runtime.lastError; // Tab may have navigated or closed
    });
    return;
  }
  broadcastToChessTabs(msg);
}

function broadcastToChessTabs(msg) {
  chrome.tabs.query({ url: ['*://*.chess.com/*', '*://*.lichess.org/*'] }, (tabs) => {
    if (chrome.runtime.lastError || !tabs) return;
    for (const tab of tabs) {
      chrome.tabs.sendMessage(tab.id, msg, () => {
        void chrome.runtime.lastError;
      });
    }
  });
}

function emitNeuralErrorToTab(tabId, requestId, code, message) {
  if (!isValidTabId(tabId) || closedNeuralTabs.has(tabId)) return;

  const normReqId = normalizeRequestId(requestId);
  if (normReqId !== null) {
    const dedupKey = `${tabId}:${normReqId}`;
    if (deliveredNeuralTerminal.has(dedupKey)) return;
    trackBoundedSet(deliveredNeuralTerminal, dedupKey, MAX_TRACKED_NEURAL_KEYS);
  }

  const safeMsg = sanitizeNeuralText(message);
  const errorData = {
    requestId: normReqId,
    tabId,
    code: code || 'NEURAL_ERROR',
    error: safeMsg,
    message: safeMsg,
    source: NEURAL_SOURCE,
  };

  chrome.tabs.sendMessage(
    tabId,
    {
      type: 'NEURAL_ERROR',
      tabId,
      requestId: normReqId,
      source: NEURAL_SOURCE,
      data: errorData,
    },
    () => {
      void chrome.runtime.lastError;
    }
  );
}

function buildRejectResult(code, error, tabId, requestId) {
  return {
    ok: false,
    code,
    error,
    tabId: isValidTabId(tabId) ? tabId : null,
    requestId: normalizeRequestId(requestId),
  };
}

const VALID_NEURAL_MODEL_VERSIONS = new Set(['v1', 'v2c']);

function normalizeRequestedModelVersion(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') return 'INVALID';
  const clean = raw.trim().toLowerCase();
  if (VALID_NEURAL_MODEL_VERSIONS.has(clean)) return clean;
  return 'INVALID';
}

function validateAndBuildNeuralForward(message, sender) {
  if (sender.id && chrome?.runtime?.id && sender.id !== chrome.runtime.id) {
    return buildRejectResult('UNAUTHORIZED_SENDER', 'Unauthorized extension sender', null, null);
  }

  const tabId = sender.tab?.id;
  if (!isValidTabId(tabId)) {
    return buildRejectResult('INVALID_TAB_ID', 'Invalid originating tab identity', null, message.requestId);
  }

  const safeReqId = isValidRequestId(message.requestId) ? normalizeRequestId(message.requestId) : null;
  if (!isValidRequestId(message.requestId)) {
    return buildRejectResult('INVALID_REQUEST', 'Malformed requestId', tabId, null);
  }

  if (message.tabId !== undefined && message.tabId !== null && message.tabId !== tabId) {
    return buildRejectResult(
      'SPOOFED_TAB_ID',
      'Payload tabId does not match originating sender.tab.id',
      tabId,
      safeReqId
    );
  }

  const rawModelInput = message.modelVersion !== undefined ? message.modelVersion : message.modelKey;
  const reqModelVersion = normalizeRequestedModelVersion(rawModelInput);
  if (reqModelVersion === 'INVALID') {
    return buildRejectResult('INVALID_REQUEST', 'Unsupported neural modelVersion requested', tabId, safeReqId);
  }

  const type = message.type;

  if (type === 'PING_NEURAL') {
    const payload = { type: 'PING_NEURAL', tabId, requestId: safeReqId };
    if (reqModelVersion) payload.modelVersion = reqModelVersion;
    return { ok: true, payload };
  }

  if (type === 'INIT_NEURAL' || type === 'RESTART_NEURAL') {
    if (
      message.workerUrl !== undefined ||
      message.modelUrl !== undefined ||
      message.modelBuffer !== undefined ||
      message.expectedHash !== undefined
    ) {
      return buildRejectResult(
        'FORBIDDEN_OPTION',
        'Internal neural worker or model paths cannot be supplied by content scripts',
        tabId,
        safeReqId
      );
    }
    if (type === 'INIT_NEURAL') {
      if (message.force !== undefined && typeof message.force !== 'boolean') {
        return buildRejectResult('INVALID_REQUEST', 'INIT_NEURAL force flag must be boolean', tabId, safeReqId);
      }
      const payload = {
        type: 'INIT_NEURAL',
        tabId,
        requestId: safeReqId,
        force: Boolean(message.force),
      };
      if (reqModelVersion) payload.modelVersion = reqModelVersion;
      return { ok: true, payload };
    }

    if (message.hard !== undefined && typeof message.hard !== 'boolean') {
      return buildRejectResult('INVALID_REQUEST', 'RESTART_NEURAL hard flag must be boolean', tabId, safeReqId);
    }
    const payload = { type: 'RESTART_NEURAL', tabId, requestId: safeReqId };
    if (message.hard !== undefined) payload.hard = message.hard;
    if (reqModelVersion) payload.modelVersion = reqModelVersion;
    return { ok: true, payload };
  }

  if (type === 'STOP_NEURAL') {
    if (
      message.targetRequestId !== undefined &&
      message.targetRequestId !== null &&
      !isValidRequestId(message.targetRequestId)
    ) {
      return buildRejectResult('INVALID_REQUEST', 'Malformed targetRequestId', tabId, safeReqId);
    }
    const payload = { type: 'STOP_NEURAL', tabId, requestId: safeReqId };
    if (message.targetRequestId !== undefined && message.targetRequestId !== null) {
      payload.targetRequestId = message.targetRequestId;
    }
    return { ok: true, payload };
  }

  if (type === 'ANALYZE_NEURAL') {
    if (message.policyOrdering === true || message.searchEngine === 'v2c-policy') {
      return buildRejectResult(
        'POLICY_ORDERING_FORBIDDEN',
        'Live V2-C search enforces policyOrdering = false per M11.4.5 validation',
        tabId,
        safeReqId
      );
    }
    if (typeof message.fen !== 'string' || message.fen.trim().length === 0 || message.fen.length > 256) {
      return buildRejectResult('INVALID_REQUEST', 'ANALYZE_NEURAL requires a valid non-empty fen string', tabId, safeReqId);
    }
    if (
      message.searchDepth !== undefined &&
      (typeof message.searchDepth !== 'number' || !Number.isFinite(message.searchDepth) || message.searchDepth < 1)
    ) {
      return buildRejectResult('INVALID_REQUEST', 'Invalid searchDepth parameter', tabId, safeReqId);
    }
    if (
      message.maxDepth !== undefined &&
      (typeof message.maxDepth !== 'number' || !Number.isFinite(message.maxDepth) || message.maxDepth < 1 || message.maxDepth > 16)
    ) {
      return buildRejectResult('INVALID_REQUEST', 'Invalid maxDepth parameter', tabId, safeReqId);
    }
    if (
      message.maxTimeMs !== undefined &&
      (typeof message.maxTimeMs !== 'number' || !Number.isFinite(message.maxTimeMs) || message.maxTimeMs < 1 || message.maxTimeMs > 5000)
    ) {
      return buildRejectResult('INVALID_REQUEST', 'Invalid maxTimeMs parameter', tabId, safeReqId);
    }
    if (
      message.maxPly !== undefined &&
      (typeof message.maxPly !== 'number' || !Number.isFinite(message.maxPly) || message.maxPly < 8 || message.maxPly > 64)
    ) {
      return buildRejectResult('INVALID_REQUEST', 'Invalid maxPly parameter', tabId, safeReqId);
    }
    if (
      message.quiescenceDepth !== undefined &&
      (typeof message.quiescenceDepth !== 'number' || !Number.isFinite(message.quiescenceDepth) || message.quiescenceDepth < 0)
    ) {
      return buildRejectResult('INVALID_REQUEST', 'Invalid quiescenceDepth parameter', tabId, safeReqId);
    }
    if (
      message.multiPV !== undefined &&
      message.multiPV !== null &&
      (typeof message.multiPV !== 'number' || !Number.isFinite(message.multiPV) || message.multiPV < 1)
    ) {
      return buildRejectResult('INVALID_REQUEST', 'Invalid multiPV parameter', tabId, safeReqId);
    }
    if (
      message.nodeLimit !== undefined &&
      (typeof message.nodeLimit !== 'number' || !Number.isFinite(message.nodeLimit) || message.nodeLimit < 1)
    ) {
      return buildRejectResult('INVALID_REQUEST', 'Invalid nodeLimit parameter', tabId, safeReqId);
    }
    if (
      message.timeoutMs !== undefined &&
      (typeof message.timeoutMs !== 'number' || !Number.isFinite(message.timeoutMs) || message.timeoutMs < 0)
    ) {
      return buildRejectResult('INVALID_REQUEST', 'Invalid timeoutMs parameter', tabId, safeReqId);
    }
    if (
      message.quietChecksInQ !== undefined &&
      (typeof message.quietChecksInQ !== 'number' || !Number.isFinite(message.quietChecksInQ) || message.quietChecksInQ < 0 || message.quietChecksInQ > 2)
    ) {
      return buildRejectResult('INVALID_REQUEST', 'Invalid quietChecksInQ parameter', tabId, safeReqId);
    }
    if (
      message.maxCheckExtensions !== undefined &&
      (typeof message.maxCheckExtensions !== 'number' || !Number.isFinite(message.maxCheckExtensions) || message.maxCheckExtensions < 0 || message.maxCheckExtensions > 4)
    ) {
      return buildRejectResult('INVALID_REQUEST', 'Invalid maxCheckExtensions parameter', tabId, safeReqId);
    }
    if (
      message.policyTopK !== undefined &&
      (typeof message.policyTopK !== 'number' || !Number.isFinite(message.policyTopK) || message.policyTopK < 1 || message.policyTopK > 10)
    ) {
      return buildRejectResult('INVALID_REQUEST', 'Invalid policyTopK parameter', tabId, safeReqId);
    }
    for (const [flagKey, flagVal] of [
      ['exactRootRanking', message.exactRootRanking],
      ['useAlphaBeta', message.useAlphaBeta],
      ['useTT', message.useTT],
      ['useMoveOrdering', message.useMoveOrdering],
      ['clearTT', message.clearTT],
      ['useCheckExtensions', message.useCheckExtensions],
      ['includePolicyHints', message.includePolicyHints],
    ]) {
      if (flagVal !== undefined && typeof flagVal !== 'boolean') {
        return buildRejectResult('INVALID_REQUEST', `Invalid ${flagKey} flag`, tabId, safeReqId);
      }
    }
    if (
      message.historyKeys !== undefined &&
      message.historyKeys !== null &&
      (!Array.isArray(message.historyKeys) || !message.historyKeys.every((k) => typeof k === 'string'))
    ) {
      return buildRejectResult('INVALID_REQUEST', 'Invalid historyKeys array', tabId, safeReqId);
    }

    const payload = {
      type: 'ANALYZE_NEURAL',
      tabId,
      requestId: safeReqId,
      fen: message.fen,
    };
    if (reqModelVersion) payload.modelVersion = reqModelVersion;
    if (message.searchDepth !== undefined) payload.searchDepth = message.searchDepth;
    if (message.maxDepth !== undefined) payload.maxDepth = message.maxDepth;
    if (message.maxTimeMs !== undefined) payload.maxTimeMs = message.maxTimeMs;
    if (message.maxPly !== undefined) payload.maxPly = message.maxPly;
    if (message.quiescenceDepth !== undefined) payload.quiescenceDepth = message.quiescenceDepth;
    if (message.multiPV !== undefined) payload.multiPV = message.multiPV;
    if (message.nodeLimit !== undefined) payload.nodeLimit = message.nodeLimit;
    if (message.timeoutMs !== undefined) payload.timeoutMs = message.timeoutMs;
    if (message.quietChecksInQ !== undefined) payload.quietChecksInQ = message.quietChecksInQ;
    if (message.maxCheckExtensions !== undefined) payload.maxCheckExtensions = message.maxCheckExtensions;
    if (message.policyTopK !== undefined) payload.policyTopK = message.policyTopK;
    if (message.exactRootRanking !== undefined) payload.exactRootRanking = message.exactRootRanking;
    if (message.useAlphaBeta !== undefined) payload.useAlphaBeta = message.useAlphaBeta;
    if (message.useTT !== undefined) payload.useTT = message.useTT;
    if (message.useMoveOrdering !== undefined) payload.useMoveOrdering = message.useMoveOrdering;
    if (message.clearTT !== undefined) payload.clearTT = message.clearTT;
    if (message.useCheckExtensions !== undefined) payload.useCheckExtensions = message.useCheckExtensions;
    if (message.includePolicyHints !== undefined) payload.includePolicyHints = message.includePolicyHints;
    if (message.policyOrdering === false) payload.policyOrdering = false;
    if (message.historyKeys !== undefined) payload.historyKeys = message.historyKeys;
    return { ok: true, payload };
  }

  return buildRejectResult('INVALID_REQUEST', 'Unsupported neural request type', tabId, safeReqId);
}

function forwardNeuralToOffscreen(payload) {
  closedNeuralTabs.delete(payload.tabId);

  const task = neuralForwardChain.then(async () => {
    const readyOk = await ensureOffscreenDocument();
    if (!readyOk) {
      const errMsg = lastOffscreenError || 'Failed to create offscreen document';
      emitNeuralErrorToTab(payload.tabId, payload.requestId, 'OFFSCREEN_CREATE_FAILED', errMsg);
      return { ok: false, code: 'OFFSCREEN_CREATE_FAILED', error: errMsg };
    }

    if (offscreenSettlePromise) {
      await offscreenSettlePromise;
    }

    if (closedNeuralTabs.has(payload.tabId)) {
      return { ok: false, code: 'TAB_CLOSED', error: 'Originating tab closed before dispatch' };
    }

    sendToOffscreen(payload, 5, (errMsg) => {
      emitNeuralErrorToTab(payload.tabId, payload.requestId, 'OFFSCREEN_UNREACHABLE', errMsg);
    });
    return { ok: true };
  });

  // Keep chain healthy even if a task throws unexpectedly
  neuralForwardChain = task.catch(() => {});
  return task;
}

function routeNeuralResponseToTab(message, sender) {
  if (!isTrustedExtensionSender(sender)) return;
  if (!message.data || typeof message.data !== 'object') return;

  const topTab = message.tabId;
  const dataTab = message.data.tabId;
  if (topTab != null && dataTab != null && topTab !== dataTab) return;
  const tabId = topTab !== undefined && topTab !== null ? topTab : (dataTab ?? null);

  const topReq = normalizeRequestId(message.requestId);
  const dataReq = normalizeRequestId(message.data.requestId);
  if (topReq !== null && dataReq !== null && topReq !== dataReq) return;
  const requestId = topReq !== null ? topReq : dataReq;

  if (message.type === 'NEURAL_RESULT' || message.type === 'NEURAL_ERROR') {
    if (!isValidTabId(tabId)) return;
  } else if (tabId !== null && !isValidTabId(tabId)) {
    return;
  }

  if (isValidTabId(tabId) && closedNeuralTabs.has(tabId)) {
    return;
  }

  if ((message.type === 'NEURAL_RESULT' || message.type === 'NEURAL_ERROR') && requestId !== null) {
    const dedupKey = `${tabId}:${requestId}`;
    if (deliveredNeuralTerminal.has(dedupKey)) return;
    trackBoundedSet(deliveredNeuralTerminal, dedupKey, MAX_TRACKED_NEURAL_KEYS);
  }

  const cleanData = { ...message.data };
  delete cleanData.workerUrl;
  delete cleanData.modelUrl;
  if (message.type === 'NEURAL_ERROR') {
    if (cleanData.error !== undefined) cleanData.error = sanitizeNeuralText(cleanData.error);
    if (cleanData.message !== undefined) cleanData.message = sanitizeNeuralText(cleanData.message);
  }

  const envelope = {
    type: message.type,
    tabId,
    requestId,
    source: NEURAL_SOURCE,
    data: cleanData,
  };

  if (isValidTabId(tabId)) {
    chrome.tabs.sendMessage(tabId, envelope, () => {
      void chrome.runtime.lastError;
    });
    return;
  }

  if (message.type === 'NEURAL_READY' && tabId === null) {
    broadcastToChessTabs(envelope);
  }
}

function handleTabRemoved(tabId) {
  if (isValidTabId(tabId)) {
    trackBoundedSet(closedNeuralTabs, tabId, MAX_TRACKED_CLOSED_TABS);
  }
  if (offscreenDocumentCreated) {
    sendToOffscreen({ type: 'TAB_CLOSED', tabId }, 0);
  } else if (typeof chrome?.runtime?.getContexts === 'function') {
    chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })
      .then((contexts) => {
        if (contexts && contexts.length > 0) {
          offscreenDocumentCreated = true;
          sendToOffscreen({ type: 'TAB_CLOSED', tabId }, 0);
        }
      })
      .catch(() => {});
  }
}

// -----------------------------------------------------------------------------
// Message Handling
// -----------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
    return false;
  }

  const isFromContentScript = Boolean(sender && sender.tab !== undefined);

  // ── Messages from Content Script ──────────────────────────────────────────
  if (isFromContentScript) {
    if (NEURAL_INBOUND_TYPES.has(message.type)) {
      const checked = validateAndBuildNeuralForward(message, sender);
      if (!checked.ok) {
        if (isValidTabId(checked.tabId)) {
          emitNeuralErrorToTab(checked.tabId, checked.requestId, checked.code, checked.error);
        }
        sendResponse({
          status: 'rejected',
          code: checked.code,
          error: checked.error,
          tabId: checked.tabId,
          requestId: checked.requestId,
          source: NEURAL_SOURCE,
        });
        return false;
      }

      const payload = checked.payload;
      forwardNeuralToOffscreen(payload).then((res) => {
        if (res && res.ok) {
          sendResponse({
            status: NEURAL_ACK_STATUS[payload.type] || 'neural_forwarded',
            tabId: payload.tabId,
            requestId: payload.requestId,
            source: NEURAL_SOURCE,
          });
        } else {
          sendResponse({
            status: 'offscreen_error',
            code: res?.code || 'OFFSCREEN_ERROR',
            error: sanitizeNeuralText(res?.error || 'Offscreen forwarding failed'),
            tabId: payload.tabId,
            requestId: payload.requestId,
            source: NEURAL_SOURCE,
          });
        }
      });
      return true;
    }

    const tabId = sender.tab.id;

    if (message.type === 'CONTENT_SCRIPT_READY') {
      ensureOffscreenDocument().then(() => {
        sendToOffscreen({ type: 'PING_ENGINE', tabId });
      });
      sendResponse({ status: 'registered', tabId });
      return true;
    }

    if (message.type === 'ANALYZE_FEN') {
      const payload = {
        type: 'ANALYZE_FEN',
        fen: message.fen,
        depth: message.depth || 18,
        elo: message.elo,
        multiPV: message.multiPV || 3,
        hashMB: message.hashMB || 16,
        movetimeMs: message.movetimeMs || null,
        completeFirst: Boolean(message.completeFirst),
        expectedMultiPV: typeof message.expectedMultiPV === 'number' ? message.expectedMultiPV : null,
        rescueDepth: typeof message.rescueDepth === 'number' ? message.rescueDepth : null,
        rescueMovetimeMs: typeof message.rescueMovetimeMs === 'number' ? message.rescueMovetimeMs : null,
        requestId: message.requestId || null,
        tabId,
      };

      const wasCreated = offscreenDocumentCreated;
      ensureOffscreenDocument().then(() => {
        if (wasCreated) {
          sendToOffscreen(payload);
        } else {
          setTimeout(() => sendToOffscreen(payload), 100);
        }
      });

      sendResponse({ status: 'forwarded' });
      return true;
    }

    if (message.type === 'STOP_ENGINE') {
      ensureOffscreenDocument().then(() => {
        sendToOffscreen({
          type: 'STOP_ENGINE',
          tabId,
          requestId: message.requestId || null,
        });
      });
      sendResponse({ status: 'stop_forwarded' });
      return true;
    }

    if (message.type === 'RESTART_ENGINE') {
      ensureOffscreenDocument().then(() => {
        sendToOffscreen({ type: 'RESTART_ENGINE', tabId });
      });
      sendResponse({ status: 'restart_forwarded' });
      return true;
    }

    return false;
  }

  // ── Messages from Offscreen Document ──────────────────────────────────────
  if (!isFromContentScript) {
    if (NEURAL_INBOUND_TYPES.has(message.type)) {
      // Never loop forwarded requests back to offscreen; reject explicitly if from untrusted web origin
      if (!isTrustedExtensionSender(sender)) {
        sendResponse({
          status: 'rejected',
          code: 'UNAUTHORIZED_SENDER',
          error: 'Unauthorized origin without tab context',
          tabId: null,
          requestId: isValidRequestId(message.requestId) ? normalizeRequestId(message.requestId) : null,
          source: NEURAL_SOURCE,
        });
      }
      return false;
    }

    if (NEURAL_OUTBOUND_TYPES.has(message.type)) {
      routeNeuralResponseToTab(message, sender);
      return false;
    }

    if (message.type === 'ENGINE_RESULT') {
      sendToTabOrBroadcast(message.tabId, {
        type: 'ENGINE_RESULT',
        data: message.data,
      });
      return false;
    }

    if (message.type === 'ENGINE_PROGRESS') {
      sendToTabOrBroadcast(message.tabId, {
        type: 'ENGINE_PROGRESS',
        data: message.data,
      });
      return false;
    }

    if (message.type === 'ENGINE_ERROR') {
      sendToTabOrBroadcast(message.tabId, {
        type: 'ENGINE_ERROR',
        data: message.data,
      });
      return false;
    }

    if (message.type === 'ENGINE_READY') {
      console.log('[Chessio] Stockfish engine is ready.');
      sendToTabOrBroadcast(message.tabId ?? null, { type: 'ENGINE_READY' });
      return false;
    }
  }

  return false;
});

// Clean up any queued work when a chess tab closes
if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener(handleTabRemoved);
}

// -----------------------------------------------------------------------------
// Extension Icon Click — Toggle UI in the active tab
// -----------------------------------------------------------------------------

if (chrome.action && chrome.action.onClicked) {
  chrome.action.onClicked.addListener(async (tab) => {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_UI' });
    } catch (err) {
      console.log('[Chessio] Content script not ready, injecting...');
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: [
          'src/core/namespace.js',
          'src/core/chess-rules.js',
          'src/engine/move-reader.js',
          'src/engine/neural-mode.js',
          'src/engine/threat-detection.js',
          'src/engine/human/chess-eval-fast.js',
          'src/engine/human/candidate-generator.js',
          'src/engine/human/human-elo-params.js',
          'src/engine/human/continuous-elo.js',
          'src/engine/human/style-modifiers.js',
          'src/engine/human/human-mode-v2.js',
          'src/engine/human-mode.js',
          'src/engine/suggestion-mode.js',
          'src/engine/advanced-analysis.js',
          'src/engine/ai-coach.js',
          'src/training/blind-mode.js',
          'src/training/puzzles.js',
          'src/core/storage.js',
          'src/core/game-library.js',
          'src/core/sound.js',
          'src/ui/shortcuts.js',
          'content.js',
        ],
      });
    }
  });
}

console.log('[Chessio] Background service worker loaded.');

ensureOffscreenDocument().catch((err) => {
  console.error('[Chessio] Failed to create offscreen document:', err);
});
