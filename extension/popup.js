/**
 * ═══════════════════════════════════════════════════════════
 * ScreenR — Popup Controller
 * Handles source selection, QR code display, state management,
 * and communication with the background service worker.
 * ═══════════════════════════════════════════════════════════
 */

(function () {
  'use strict';

  /* ── State ────────────────────────────────────────────── */
  let selectedSource = 'screen-only';
  let selectedMicSource = 'desktop';
  let roomId = null;
  let isRecording = false;
  let mobileConnected = false;
  let recordingStartTime = null;
  let timerInterval = null;
  let pollInterval = null;
  let serverUrl = 'http://localhost:3000';
  let currentMobileUrl = '';

  /* ── DOM Refs ─────────────────────────────────────────── */
  const sourceOptions = document.querySelectorAll('.source-option');
  const qrCard = document.getElementById('qrCard');
  const qrCanvas = document.getElementById('qrCanvas');
  const qrStatus = document.getElementById('qrStatus');
  const qrStatusText = document.getElementById('qrStatusText');
  const copyLinkBtn = document.getElementById('copyLinkBtn');
  const copyLinkText = document.getElementById('copyLinkText');
  const recordBtn = document.getElementById('recordBtn');
  const recordBtnText = document.getElementById('recordBtnText');
  const timerEl = document.getElementById('timer');
  const statusDot = document.getElementById('statusDot');
  const statusText = document.getElementById('statusText');
  const errorMsg = document.getElementById('errorMsg');
  const audioToggle = document.getElementById('audioToggle');
  const serverInput = document.getElementById('serverInput');
  const micOptions = document.querySelectorAll('.mic-option');
  const micMobileBtn = document.getElementById('micMobile');

  /* ════════════════════════════════════════════════════════
     Initialization
     ════════════════════════════════════════════════════════ */

  document.addEventListener('DOMContentLoaded', init);

  async function init() {
    // Restore persisted state
    const state = await chrome.storage.local.get([
      'selectedSource', 'roomId', 'isRecording',
      'recordingStartTime', 'serverUrl', 'mobileConnected',
      'selectedMicSource'
    ]);

    if (state.serverUrl) {
      serverUrl = state.serverUrl;
      serverInput.value = serverUrl;
    }

    if (state.isRecording) {
      isRecording = true;
      recordingStartTime = state.recordingStartTime;
      selectedSource = state.selectedSource || 'screen-only';
      updateRecordingUI(true);
    }

    if (state.selectedSource) {
      selectedSource = state.selectedSource;
      updateSourceUI(selectedSource);
    }

    if (state.selectedMicSource) {
      selectedMicSource = state.selectedMicSource;
    }
    updateMicUI();

    if (state.mobileConnected) {
      mobileConnected = true;
    }

    if (selectedSource === 'mobile' && state.roomId && !isRecording) {
      roomId = state.roomId;
      showQRCard();
      startPolling();
      // Rebuild the pairing URL and render QR code when popup is reopened
      fetch(`${serverUrl}/api/info`)
        .then(resp => resp.json())
        .then(info => {
          const httpsPort = info.httpsPort || 3443;
          currentMobileUrl = `https://${info.ip}:${httpsPort}/mobile/?room=${roomId}`;
          renderQR(currentMobileUrl);
        }).catch(err => console.error('Failed to restore mobile session QR:', err));
    }

    // Bind source selection
    sourceOptions.forEach(opt => {
      opt.addEventListener('click', () => {
        if (isRecording) return; // Don't switch during recording
        selectSource(opt.dataset.source);
      });
    });

    // Audio toggle
    audioToggle.addEventListener('click', () => {
      audioToggle.classList.toggle('active');
      const isActive = audioToggle.classList.contains('active');
      audioToggle.setAttribute('aria-checked', isActive);
    });

    // Mic source selection
    micOptions.forEach(opt => {
      opt.addEventListener('click', () => {
        if (isRecording) return;
        if (opt.classList.contains('disabled')) return;
        selectMicSource(opt.dataset.mic);
      });
    });

    // Server URL
    serverInput.addEventListener('change', () => {
      serverUrl = serverInput.value.replace(/\/+$/, '');
      chrome.storage.local.set({ serverUrl });
    });

    // Copy pairing link button
    copyLinkBtn.addEventListener('click', () => {
      if (!currentMobileUrl) return;
      navigator.clipboard.writeText(currentMobileUrl).then(() => {
        const prevText = copyLinkText.textContent;
        copyLinkText.textContent = 'Copied!';
        copyLinkBtn.style.borderColor = 'var(--accent-emerald)';
        copyLinkBtn.style.color = 'var(--accent-emerald)';
        setTimeout(() => {
          copyLinkText.textContent = prevText;
          copyLinkBtn.style.borderColor = '';
          copyLinkBtn.style.color = '';
        }, 2000);
      }).catch(err => {
        console.error('Failed to copy text:', err);
      });
    });

    // Record button
    recordBtn.addEventListener('click', handleRecordClick);

    // Listen for messages from background/content
    chrome.runtime.onMessage.addListener(handleMessage);
  }

  /* ════════════════════════════════════════════════════════
     Source Selection
     ════════════════════════════════════════════════════════ */

  function selectSource(source) {
    selectedSource = source;
    chrome.storage.local.set({ selectedSource: source });
    updateSourceUI(source);

    if (source === 'mobile') {
      initMobileSession();
    } else {
      cleanupMobileSession();
      qrCard.classList.add('hidden');
    }
  }

  function updateSourceUI(source) {
    sourceOptions.forEach(opt => {
      opt.classList.toggle('active', opt.dataset.source === source);
    });
    updateMicUI();
  }

  /* ── Mic Source Selection ───────────────────────────────── */

  function selectMicSource(mic) {
    selectedMicSource = mic;
    chrome.storage.local.set({ selectedMicSource: mic });
    updateMicUI();
  }

  function updateMicUI() {
    // Mobile mic is only available when video source is 'mobile'
    const isMobileSource = selectedSource === 'mobile';

    if (!isMobileSource) {
      // Force desktop mic when not using mobile camera
      micMobileBtn.classList.add('disabled');
      if (selectedMicSource === 'mobile') {
        selectedMicSource = 'desktop';
        chrome.storage.local.set({ selectedMicSource: 'desktop' });
      }
    } else {
      micMobileBtn.classList.remove('disabled');
    }

    micOptions.forEach(opt => {
      opt.classList.toggle('active', opt.dataset.mic === selectedMicSource);
    });
  }

  /* ════════════════════════════════════════════════════════
     Mobile Camera (QR Pairing)
     ════════════════════════════════════════════════════════ */

  async function initMobileSession() {
    // Generate fresh room ID
    roomId = crypto.randomUUID();
    await chrome.storage.local.set({ roomId, mobileConnected: false });
    mobileConnected = false;

    // Show QR card
    showQRCard();

    // Fetch server info for LAN IP
    try {
      const resp = await fetch(`${serverUrl}/api/info`);
      if (!resp.ok) throw new Error(`Server returned ${resp.status}`);
      const info = await resp.json();

      // Use HTTPS URL so mobile browser can access camera (requires secure context)
      const httpsPort = info.httpsPort || 3443;
      const mobileUrl = `https://${info.ip}:${httpsPort}/mobile/?room=${roomId}`;
      currentMobileUrl = mobileUrl;
      renderQR(mobileUrl);
      startPolling();
    } catch (err) {
      showError('Cannot reach signaling server. Ensure it\'s running at ' + serverUrl);
      console.error('Server fetch failed:', err);
    }
  }

  function showQRCard() {
    qrCard.classList.remove('hidden');
    updateQRStatus('waiting');
  }

  function renderQR(url) {
    try {
      QRCode.renderToCanvas(qrCanvas, url, {
        foreground: '#0D0D11',
        background: '#FFFFFF'
      });
    } catch (err) {
      console.error('QR generation failed:', err);
      showError('Failed to generate QR code: ' + err.message);
    }
  }

  function updateQRStatus(status) {
    if (status === 'connected') {
      qrStatus.className = 'qr-status connected';
      qrStatus.innerHTML = `
        <svg class="check-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        <span>Mobile connected</span>
      `;
      statusDot.classList.add('active');
      statusText.textContent = 'Paired';
    } else {
      qrStatus.className = 'qr-status';
      qrStatus.innerHTML = `
        <div class="spinner"></div>
        <span>Waiting for device…</span>
      `;
      statusDot.classList.remove('active');
      statusText.textContent = 'Ready';
    }
  }

  /**
   * Poll the server's room status to detect when mobile connects.
   * This avoids needing a persistent WebSocket in the popup
   * (which would conflict with the content script's connection).
   */
  function startPolling() {
    stopPolling();
    pollInterval = setInterval(async () => {
      if (!roomId) return;
      try {
        const resp = await fetch(`${serverUrl}/api/room/${roomId}`);
        const data = await resp.json();
        if (data.mobile && !mobileConnected) {
          mobileConnected = true;
          chrome.storage.local.set({ mobileConnected: true });
          updateQRStatus('connected');
        } else if (!data.mobile && mobileConnected) {
          mobileConnected = false;
          chrome.storage.local.set({ mobileConnected: false });
          updateQRStatus('waiting');
        }
      } catch (err) {
        // Server unreachable, will retry
      }
    }, 2000);
  }

  function stopPolling() {
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
  }

  function cleanupMobileSession() {
    stopPolling();
    mobileConnected = false;
    roomId = null;
    chrome.storage.local.set({ mobileConnected: false, roomId: null });
  }

  /* ════════════════════════════════════════════════════════
     Recording Controls
     ════════════════════════════════════════════════════════ */

  async function handleRecordClick() {
    if (isRecording) {
      // Stop recording
      chrome.runtime.sendMessage({ action: 'stop-recording' });
      isRecording = false;
      chrome.storage.local.set({ isRecording: false });
      updateRecordingUI(false);
    } else {
      // Validate mobile connection
      if (selectedSource === 'mobile' && !mobileConnected) {
        showError('Connect your mobile device first by scanning the QR code.');
        return;
      }

      const includeAudio = audioToggle.classList.contains('active');

      // Send start command to background. This will inject content.js
      // and immediately trigger the screen capture picker.
      // The UI will update when we receive 'recording-started' from content script.
      chrome.runtime.sendMessage({
        action: 'start-recording',
        sourceType: selectedSource,
        roomId: roomId,
        serverUrl: serverUrl,
        includeAudio: includeAudio,
        micSource: selectedMicSource
      }, (response) => {
        if (chrome.runtime.lastError) {
          showError('Extension error: ' + chrome.runtime.lastError.message);
          return;
        }
        if (response && response.error) {
          showError(response.error);
        }
        // Don't update UI here. Wait for 'recording-started' message.
      });
    }
  }

  function updateRecordingUI(recording) {
    if (recording) {
      recordBtn.className = 'record-btn recording';
      recordBtnText.textContent = 'Stop Recording';
      timerEl.classList.remove('hidden');
      statusDot.classList.add('active');
      statusText.textContent = 'Recording';
      startTimer();

      // Disable source switching
      sourceOptions.forEach(opt => opt.style.pointerEvents = 'none');
      sourceOptions.forEach(opt => opt.style.opacity = '0.5');
    } else {
      recordBtn.className = 'record-btn ready';
      recordBtnText.textContent = 'Start Recording';
      timerEl.classList.add('hidden');
      timerEl.textContent = '00:00';
      stopTimer();

      if (!mobileConnected) {
        statusDot.classList.remove('active');
        statusText.textContent = 'Ready';
      } else {
        statusDot.classList.add('active');
        statusText.textContent = 'Paired';
      }

      // Re-enable source switching
      sourceOptions.forEach(opt => opt.style.pointerEvents = '');
      sourceOptions.forEach(opt => opt.style.opacity = '');
    }
  }

  /* ── Timer ────────────────────────────────────────────── */

  function startTimer() {
    stopTimer();
    timerInterval = setInterval(() => {
      const elapsed = Date.now() - (recordingStartTime || Date.now());
      const totalSecs = Math.floor(elapsed / 1000);
      const mins = String(Math.floor(totalSecs / 60)).padStart(2, '0');
      const secs = String(totalSecs % 60).padStart(2, '0');
      timerEl.textContent = `${mins}:${secs}`;
    }, 500);
  }

  function stopTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  /* ════════════════════════════════════════════════════════
     Message Handling (from background/content)
     ════════════════════════════════════════════════════════ */

  function handleMessage(msg, sender, sendResponse) {
    switch (msg.action) {
      case 'recording-started':
        // Content script confirmed that recording has actually begun
        isRecording = true;
        recordingStartTime = Date.now();
        chrome.storage.local.set({ isRecording: true, recordingStartTime });
        updateRecordingUI(true);
        break;

      case 'recording-stopped':
        isRecording = false;
        chrome.storage.local.set({ isRecording: false });
        updateRecordingUI(false);
        break;

      case 'recording-cancelled':
        // User dismissed the screen picker, reset everything
        isRecording = false;
        chrome.storage.local.set({ isRecording: false });
        updateRecordingUI(false);
        break;

      case 'recording-error':
        showError(msg.error || 'Recording failed');
        isRecording = false;
        chrome.storage.local.set({ isRecording: false });
        updateRecordingUI(false);
        break;

      case 'state-update':
        if (msg.mobileConnected !== undefined) {
          mobileConnected = msg.mobileConnected;
          updateQRStatus(mobileConnected ? 'connected' : 'waiting');
        }
        break;
    }
  }

  /* ── Error Display ────────────────────────────────────── */

  function showError(message) {
    errorMsg.textContent = message;
    errorMsg.classList.remove('hidden');
    setTimeout(() => errorMsg.classList.add('hidden'), 6000);
  }

})();
