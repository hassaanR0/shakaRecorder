/**
 * ═══════════════════════════════════════════════════════════
 * ScreenR — Background Service Worker
 * Handles content script injection, message relay between
 * popup and content scripts, and extension badge management.
 * ═══════════════════════════════════════════════════════════
 */

/* ── State ──────────────────────────────────────────────── */
let activeTabId = null;
let isRecording = false;

/* ════════════════════════════════════════════════════════════
   Message Router
   ════════════════════════════════════════════════════════════ */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.action) {

    /* ── Start Recording ──────────────────────────────── */
    case 'start-recording':
      handleStartRecording(msg, sendResponse);
      return true; // async response

    /* ── Stop Recording ───────────────────────────────── */
    case 'stop-recording':
      handleStopRecording(sendResponse);
      return true;

    /* ── Content script signals ───────────────────────── */
    case 'recording-started':
      isRecording = true;
      updateBadge('REC', '#EF4444');
      // Persist state so popup can read it when reopened
      chrome.storage.local.set({ isRecording: true, recordingStartTime: Date.now() });
      // Forward to popup so it can update its UI (if still open)
      chrome.runtime.sendMessage({ action: 'recording-started' }).catch(() => {});
      sendResponse({ success: true });
      break;

    case 'recording-stopped':
      isRecording = false;
      activeTabId = null;
      updateBadge('', '');
      chrome.storage.local.set({ isRecording: false });
      // Forward to popup if open
      chrome.runtime.sendMessage({ action: 'recording-stopped' }).catch(() => {});
      sendResponse({ success: true });
      break;

    case 'recording-error':
      isRecording = false;
      activeTabId = null;
      updateBadge('ERR', '#EF4444');
      chrome.runtime.sendMessage({ action: 'recording-error', error: msg.error }).catch(() => {});
      sendResponse({ success: true });
      break;

    case 'recording-cancelled':
      isRecording = false;
      activeTabId = null;
      updateBadge('', '');
      chrome.storage.local.set({ isRecording: false });
      chrome.runtime.sendMessage({ action: 'recording-cancelled' }).catch(() => {});
      sendResponse({ success: true });
      break;

    default:
      sendResponse({ error: 'Unknown action: ' + msg.action });
  }
});

/* ════════════════════════════════════════════════════════════
   Recording Lifecycle
   ════════════════════════════════════════════════════════════ */

async function handleStartRecording(msg, sendResponse) {
  try {
    // Get the current active tab
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tab || !tab.id) {
      sendResponse({ error: 'No active tab found' });
      return;
    }

    // Check if we can inject into this tab
    if (tab.url.startsWith('chrome://') || tab.url.startsWith('chrome-extension://') || tab.url.startsWith('about:')) {
      sendResponse({ error: 'Cannot record on browser internal pages. Navigate to a website first.' });
      return;
    }

    activeTabId = tab.id;

    const initMsg = {
      action: 'init-capture',
      sourceType: msg.sourceType,
      roomId: msg.roomId,
      serverUrl: msg.serverUrl,
      includeAudio: msg.includeAudio,
      micSource: msg.micSource || 'desktop'
    };

    // Try sending message to existing content script first
    // (avoids re-injecting and creating duplicate listeners)
    try {
      const response = await chrome.tabs.sendMessage(tab.id, initMsg);
      if (response && response.success) {
        updateBadge('●', '#10B981');
        sendResponse({ success: true });
        return;
      }
    } catch (e) {
      // Content script not present — need to inject
      console.log('[ScreenR] Content script not found, injecting...');
    }

    // Inject content script (first time only)
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content.js']
      });
    } catch (injectErr) {
      console.error('Content script injection failed:', injectErr);
      sendResponse({ error: 'Failed to inject recording script: ' + injectErr.message });
      return;
    }

    // Wait briefly for content script to initialize, then send config
    setTimeout(() => {
      chrome.tabs.sendMessage(tab.id, initMsg, (response) => {
        if (chrome.runtime.lastError) {
          console.error('Content script comm error:', chrome.runtime.lastError);
          sendResponse({ error: 'Content script not responding' });
          return;
        }
        if (response && response.success) {
          updateBadge('●', '#10B981');
          sendResponse({ success: true });
        } else {
          sendResponse({ error: response?.error || 'Content script init failed' });
        }
      });
    }, 200);

  } catch (err) {
    console.error('Start recording error:', err);
    sendResponse({ error: err.message });
  }
}

async function handleStopRecording(sendResponse) {
  if (activeTabId) {
    try {
      await chrome.tabs.sendMessage(activeTabId, { action: 'stop-capture' });
    } catch (err) {
      console.error('Stop message failed:', err);
    }
  }
  isRecording = false;
  updateBadge('', '');
  sendResponse({ success: true });
}

/* ════════════════════════════════════════════════════════════
   Badge Management
   ════════════════════════════════════════════════════════════ */

function updateBadge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) {
    chrome.action.setBadgeBackgroundColor({ color });
  }
}

/* ════════════════════════════════════════════════════════════
   Extension Lifecycle
   ════════════════════════════════════════════════════════════ */

// Clean up on extension install/update
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({
    isRecording: false,
    mobileConnected: false,
    selectedSource: 'screen-only'
  });
  updateBadge('', '');
  console.log('ScreenR installed/updated');
});

// Handle tab close during recording
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === activeTabId) {
    isRecording = false;
    activeTabId = null;
    updateBadge('', '');
    chrome.storage.local.set({ isRecording: false });
    chrome.runtime.sendMessage({ action: 'recording-stopped' }).catch(() => {});
  }
});
