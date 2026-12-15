// =============================================================================
// background.js — Service Worker (Manifest V3)
// =============================================================================
// Message router between chess tabs (content scripts) and the hidden
// offscreen document (Stockfish WASM worker). Supports strict per-tab routing
// and requestId correlation so multiple open tabs never overwrite each other.
// =============================================================================

let offscreenDocumentCreated = false;

async function ensureOffscreenDocument() {
  if (offscreenDocumentCreated) return;

  try {
    const existingContexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
    });
    if (existingContexts.length > 0) {
      offscreenDocumentCreated = true;
      return;
    }
  } catch (e) {
    // getContexts may not be available in older Chrome; fall through
  }

  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['WORKERS'],
      justification: 'Run Stockfish WASM engine in a Web Worker for chess analysis',
    });
  } catch (e) {
    if (!e.message?.includes('single offscreen')) {
      console.error('[Chessio] Failed to create offscreen document:', e);
      return;
    }
  }

  offscreenDocumentCreated = true;
  console.log('[Chessio] Offscreen document created.');
}

function sendToOffscreen(msg, retriesLeft = 5) {
  chrome.runtime.sendMessage(msg, () => {
    if (chrome.runtime.lastError) {
      if (retriesLeft > 0) {
        setTimeout(() => sendToOffscreen(msg, retriesLeft - 1), 350);
      } else {
        console.error('[Chessio] Could not reach offscreen document:', chrome.runtime.lastError.message);
      }
    }
  });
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

// -----------------------------------------------------------------------------
// Message Handling
// -----------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const isFromContentScript = sender.tab !== undefined;

  // ── Messages from Content Script ──────────────────────────────────────────
  if (isFromContentScript) {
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
  }

  // ── Messages from Offscreen Document ──────────────────────────────────────
  if (!isFromContentScript) {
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
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (offscreenDocumentCreated) {
      sendToOffscreen({ type: 'TAB_CLOSED', tabId }, 0);
    }
  });
}

// -----------------------------------------------------------------------------
// Extension Icon Click — Toggle UI in the active tab
// -----------------------------------------------------------------------------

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
        'src/engine/human-mode.js',
        'src/engine/threat-detection.js',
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

console.log('[Chessio] Background service worker loaded.');

ensureOffscreenDocument().catch((err) => {
  console.error('[Chessio] Failed to create offscreen document:', err);
});
