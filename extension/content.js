/**
 * ═══════════════════════════════════════════════════════════
 * ScreenR — Content Script
 * Injected into the active tab by background.js.
 * Handles:
 *   1. Floating control panel (capture trigger + recording UI)
 *   2. Screen capture via getDisplayMedia
 *   3. WebRTC peer connection for mobile camera
 *   4. Integrated webcam via getUserMedia
 *   5. PiP circular draggable overlay
 *   6. Canvas compositing pipeline (screen + camera)
 *   7. MediaRecorder with VP9 encoding
 * ═══════════════════════════════════════════════════════════
 */

(function () {
  'use strict';

  /* ── Guard against double injection ───────────────────── */
  if (window.__screenR_active) {
    // Already injected — just listen for new messages
    return;
  }
  window.__screenR_active = true;

  /* ── Constants ────────────────────────────────────────── */
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' }
  ];

  const PIP_SIZE = 180;
  const PIP_MARGIN = 24;
  const CANVAS_WIDTH = 1920;
  const CANVAS_HEIGHT = 1080;
  const CANVAS_FPS = 60;

  /* ── State ────────────────────────────────────────────── */
  let config = null;
  let screenStream = null;
  let cameraStream = null;
  let mediaRecorder = null;
  let recordedChunks = [];
  let ws = null;
  let peerConnection = null;
  let isRecording = false;
  let isInitializing = false;
  let recordingStartTime = null;
  let timerInterval = null;

  /* ── DOM Elements (created dynamically) ───────────────── */
  let pipOverlay = null;
  let compositeCanvas = null;
  let compositeCtx = null;
  let screenVideo = null;
  let cameraVideo = null;
  let animationFrameId = null;
  let desktopMicStream = null;
  let audioContext = null;

  /* ════════════════════════════════════════════════════════
     Message Handler (from background.js)
     ════════════════════════════════════════════════════════ */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    switch (msg.action) {
      case 'init-capture':
        config = msg;
        initCapture();
        sendResponse({ success: true });
        break;

      case 'stop-capture':
        stopRecording();
        sendResponse({ success: true });
        break;

      default:
        sendResponse({ error: 'Unknown action' });
    }
    return true;
  });

  /* ════════════════════════════════════════════════════════
     Initialization
     ════════════════════════════════════════════════════════ */

  async function initCapture() {
    // Guard against duplicate calls (e.g. user clicks Start Recording multiple times)
    if (isInitializing || isRecording) {
      console.log('[ScreenR] Already initializing or recording, ignoring duplicate init');
      return;
    }
    isInitializing = true;

    injectStyles();

    // For mobile mode, start WebRTC connection before capture
    if (config.sourceType === 'mobile' && config.roomId) {
      connectSignaling();
    }

    // For integrated webcam, start camera BEFORE screen capture
    // so the PiP overlay is ready when screen picker appears
    if (config.sourceType === 'integrated') {
      await startIntegratedCamera();
    }

    // Immediately trigger the screen capture picker
    await startCapture();

    isInitializing = false;
  }

  /* ════════════════════════════════════════════════════════
     Injected Styles
     ════════════════════════════════════════════════════════ */

  function injectStyles() {
    if (document.getElementById('screenr-injected-styles')) return;

    const style = document.createElement('style');
    style.id = 'screenr-injected-styles';
    style.textContent = `
      /* ── PiP Overlay ─────────────────────────────────── */
      #screenr-pip-overlay {
        position: fixed;
        bottom: ${PIP_MARGIN + 60}px;
        left: ${PIP_MARGIN}px;
        width: ${PIP_SIZE}px;
        height: ${PIP_SIZE}px;
        border-radius: 50%;
        overflow: hidden;
        z-index: 2147483646;
        cursor: grab;
        user-select: none;
        transition: box-shadow 0.3s ease, border-color 0.3s ease;
        border: 3px solid #10B981;
        box-shadow:
          0 0 20px rgba(16, 185, 129, 0.35),
          0 4px 16px rgba(0, 0, 0, 0.5);
        animation: screenr-pipAppear 0.5s cubic-bezier(0.34, 1.56, 0.64, 1);
      }

      @keyframes screenr-pipAppear {
        from { opacity: 0; transform: scale(0.5); }
        to   { opacity: 1; transform: scale(1); }
      }

      #screenr-pip-overlay:hover {
        box-shadow:
          0 0 28px rgba(16, 185, 129, 0.5),
          0 6px 24px rgba(0, 0, 0, 0.6);
        border-color: #34D399;
      }

      #screenr-pip-overlay:active {
        cursor: grabbing;
      }

      #screenr-pip-overlay video {
        width: 100%;
        height: 100%;
        object-fit: cover;
        transform: scaleX(-1);
        pointer-events: none;
      }

      /* Skeleton fallback */
      #screenr-pip-overlay .screenr-pip-skeleton {
        position: absolute;
        inset: 0;
        background: #1A1A21;
        display: flex;
        align-items: center;
        justify-content: center;
        border-radius: 50%;
      }

      #screenr-pip-overlay .screenr-pip-skeleton::after {
        content: '';
        width: 40px;
        height: 40px;
        border: 3px solid #27272A;
        border-top-color: #10B981;
        border-radius: 50%;
        animation: screenr-spin 0.8s linear infinite;
      }

      @keyframes screenr-spin {
        to { transform: rotate(360deg); }
      }

      /* ── Hidden compositing canvas (off-screen) ──────── */
      #screenr-composite-canvas {
        position: fixed;
        top: -9999px;
        left: -9999px;
        pointer-events: none;
        opacity: 0;
      }
    `;
    document.head.appendChild(style);
  }



  /* ════════════════════════════════════════════════════════
     Screen Capture
     ════════════════════════════════════════════════════════ */

  async function startCapture() {
    try {
      // Request screen capture (this triggers the browser's picker immediately)
      const displayMediaOptions = {
        video: {
          width: { ideal: CANVAS_WIDTH },
          height: { ideal: CANVAS_HEIGHT },
          frameRate: { ideal: CANVAS_FPS }
        },
        audio: config.includeAudio ? {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        } : false
      };

      screenStream = await navigator.mediaDevices.getDisplayMedia(displayMediaOptions);

      // Handle user stopping the screen share via the browser's native button
      screenStream.getVideoTracks()[0].addEventListener('ended', () => {
        console.log('[ScreenR] Screen share stopped by user');
        stopRecording();
      });

      // Start the recording pipeline
      startRecordingPipeline();

    } catch (err) {
      if (err.name === 'NotAllowedError') {
        console.log('[ScreenR] Screen capture cancelled by user');
        // User cancelled the picker — notify background so popup can reset
        chrome.runtime.sendMessage({ action: 'recording-cancelled' });
        cleanup();
      } else {
        console.error('[ScreenR] Screen capture error:', err);
        notifyError('Screen capture failed: ' + err.message);
      }
    }
  }

  /* ════════════════════════════════════════════════════════
     Recording Pipeline
     ════════════════════════════════════════════════════════ */

  async function startRecordingPipeline() {
    isRecording = true;
    recordingStartTime = Date.now();

    if (config.sourceType === 'screen-only') {
      // Direct screen recording — no canvas compositing needed
      // But we may still need to mix in desktop mic audio
      if (config.includeAudio && config.micSource === 'desktop') {
        await captureDesktopMic();
        const mixedStream = await mixAudioIntoStream(screenStream);
        startMediaRecorder(mixedStream);
      } else {
        startMediaRecorder(screenStream);
      }
    } else {
      // If using desktop mic, capture it before compositing
      if (config.includeAudio && config.micSource === 'desktop') {
        await captureDesktopMic();
      }
      // Composite screen + camera on canvas
      createCompositeCanvas();
      startCompositingLoop();
    }



    // Notify background that recording has actually started
    chrome.runtime.sendMessage({ action: 'recording-started' });
  }

  /* ── Canvas Compositing ─────────────────────────────── */

  function createCompositeCanvas() {
    compositeCanvas = document.createElement('canvas');
    compositeCanvas.id = 'screenr-composite-canvas';
    compositeCanvas.width = CANVAS_WIDTH;
    compositeCanvas.height = CANVAS_HEIGHT;
    compositeCtx = compositeCanvas.getContext('2d', { alpha: false });
    document.body.appendChild(compositeCanvas);

    // Create hidden video elements for stream playback
    screenVideo = document.createElement('video');
    screenVideo.srcObject = screenStream;
    screenVideo.muted = true;
    screenVideo.playsInline = true;
    screenVideo.play().catch(() => {});

    if (cameraStream) {
      createCameraVideoElement();
    }
  }

  function createCameraVideoElement() {
    if (cameraVideo) return;
    cameraVideo = document.createElement('video');
    cameraVideo.srcObject = cameraStream;
    cameraVideo.muted = true;
    cameraVideo.playsInline = true;
    cameraVideo.play().catch(() => {});
  }

  function startCompositingLoop() {
    // ── Camera overlay strategy ──────────────────────────────────────
    // The DOM PiP overlay (#screenr-pip-overlay) remains visible and
    // draggable during recording. getDisplayMedia captures the entire
    // screen including the PiP overlay, so the camera circle is already
    // embedded in the screen capture feed. We do NOT draw a second
    // camera circle on the canvas — that would create duplicates.
    // The canvas only draws the raw screen capture (which includes PiP).
    // ────────────────────────────────────────────────────────────────

    function drawFrame() {
      if (!isRecording) return;

      // Draw screen as full background (already includes the visible PiP overlay)
      if (screenVideo && screenVideo.readyState >= 2) {
        compositeCtx.drawImage(screenVideo, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
      } else {
        // Fallback: black background
        compositeCtx.fillStyle = '#0D0D11';
        compositeCtx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
      }

      animationFrameId = requestAnimationFrame(drawFrame);
    }

    drawFrame();

    // Create composite stream and start recorder
    const compositeStream = compositeCanvas.captureStream(CANVAS_FPS);

    // Mix audio from all available sources using AudioContext
    if (config.includeAudio) {
      audioContext = new AudioContext();
      const destination = audioContext.createMediaStreamDestination();
      let hasAudioSource = false;

      // System / tab audio from screen capture
      if (screenStream) {
        const screenAudioTracks = screenStream.getAudioTracks();
        if (screenAudioTracks.length > 0) {
          const screenSource = audioContext.createMediaStreamSource(
            new MediaStream(screenAudioTracks)
          );
          screenSource.connect(destination);
          hasAudioSource = true;
        }
      }

      // Voice audio — from mobile mic (via WebRTC) or desktop mic
      if (config.micSource === 'mobile' && cameraStream) {
        const cameraAudioTracks = cameraStream.getAudioTracks();
        if (cameraAudioTracks.length > 0) {
          const cameraSource = audioContext.createMediaStreamSource(
            new MediaStream(cameraAudioTracks)
          );
          cameraSource.connect(destination);
          hasAudioSource = true;
        }
      } else if (config.micSource === 'desktop' && desktopMicStream) {
        const micAudioTracks = desktopMicStream.getAudioTracks();
        if (micAudioTracks.length > 0) {
          const micSource = audioContext.createMediaStreamSource(
            new MediaStream(micAudioTracks)
          );
          micSource.connect(destination);
          hasAudioSource = true;
        }
      }

      if (hasAudioSource) {
        const mixedAudioTracks = destination.stream.getAudioTracks();
        for (const track of mixedAudioTracks) {
          compositeStream.addTrack(track);
        }
      }
    }

    startMediaRecorder(compositeStream);
  }

  /* ── Desktop Mic Capture ─────────────────────────────── */

  async function captureDesktopMic() {
    try {
      desktopMicStream = await navigator.mediaDevices.getUserMedia({
        video: false,
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
      console.log('[ScreenR] Desktop microphone captured');
    } catch (err) {
      console.warn('[ScreenR] Desktop mic capture failed:', err.message);
      desktopMicStream = null;
    }
  }

  /**
   * Mix desktop mic audio into an existing stream (used for screen-only mode).
   * Combines system audio from screenStream + desktop mic into one output stream.
   */
  async function mixAudioIntoStream(baseStream) {
    audioContext = new AudioContext();
    const destination = audioContext.createMediaStreamDestination();
    let hasAudioSource = false;

    // System audio from screen capture
    const screenAudioTracks = baseStream.getAudioTracks();
    if (screenAudioTracks.length > 0) {
      const screenSource = audioContext.createMediaStreamSource(
        new MediaStream(screenAudioTracks)
      );
      screenSource.connect(destination);
      hasAudioSource = true;
    }

    // Desktop microphone
    if (desktopMicStream) {
      const micTracks = desktopMicStream.getAudioTracks();
      if (micTracks.length > 0) {
        const micSource = audioContext.createMediaStreamSource(
          new MediaStream(micTracks)
        );
        micSource.connect(destination);
        hasAudioSource = true;
      }
    }

    // Build output: video from base stream + mixed audio
    const outputStream = new MediaStream();
    baseStream.getVideoTracks().forEach(t => outputStream.addTrack(t));

    if (hasAudioSource) {
      destination.stream.getAudioTracks().forEach(t => outputStream.addTrack(t));
    }

    return outputStream;
  }

  /* ── MediaRecorder ──────────────────────────────────── */

  /** Resolves when MediaRecorder has finished and the file has been downloaded. */
  let _recorderStopPromise = null;

  function startMediaRecorder(stream) {
    recordedChunks = [];

    // Try VP9 first, fall back to VP8, then default
    const mimeTypes = [
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm'
    ];

    let selectedMime = 'video/webm';
    for (const mime of mimeTypes) {
      if (MediaRecorder.isTypeSupported(mime)) {
        selectedMime = mime;
        break;
      }
    }

    try {
      mediaRecorder = new MediaRecorder(stream, {
        mimeType: selectedMime,
        videoBitsPerSecond: 5000000 // 5 Mbps
      });
    } catch (err) {
      console.warn('[ScreenR] MediaRecorder creation with options failed, using defaults');
      mediaRecorder = new MediaRecorder(stream);
    }

    mediaRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        recordedChunks.push(event.data);
      }
    };

    // Create a promise that resolves when onstop fires and download completes
    _recorderStopPromise = new Promise((resolve) => {
      mediaRecorder.onstop = () => {
        if (recordedChunks.length === 0) {
          console.warn('[ScreenR] No data recorded');
          resolve();
          return;
        }

        // Show processing toast for larger recordings (> ~5 MB or > 30s)
        const totalSize = recordedChunks.reduce((sum, c) => sum + c.size, 0);
        const recordingDuration = recordingStartTime ? (Date.now() - recordingStartTime) : 0;
        const isLarge = totalSize > 5 * 1024 * 1024 || recordingDuration > 30000;
        let toast = null;

        if (isLarge) {
          toast = showProcessingToast(totalSize);
        }

        console.log(`[ScreenR] Building blob from ${recordedChunks.length} chunks (${(totalSize / 1024 / 1024).toFixed(1)} MB)...`);

        // Build blob (can be slow for large recordings)
        try {
          const blob = new Blob(recordedChunks, { type: selectedMime });
          recordedChunks = [];
          downloadRecording(blob);
        } catch (err) {
          console.error('[ScreenR] Blob creation failed:', err);
          notifyError('Failed to process recording: ' + err.message);
        }

        if (toast) {
          removeProcessingToast(toast);
        }

        resolve();
      };
    });

    mediaRecorder.onerror = (event) => {
      console.error('[ScreenR] MediaRecorder error:', event.error);
      notifyError('Recording error: ' + (event.error?.message || 'Unknown'));
    };

    // Collect chunks every second
    mediaRecorder.start(1000);
    console.log(`[ScreenR] Recording started (${selectedMime})`);
  }

  function downloadRecording(blob) {
    const timestamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
    const filename = `ScreenR_${timestamp}.webm`;

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();

    // Cleanup after download starts
    setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 3000);

    console.log(`[ScreenR] Recording saved: ${filename} (${(blob.size / 1024 / 1024).toFixed(1)} MB)`);
  }

  /* ── Processing Toast ─────────────────────────────────── */

  function showProcessingToast(totalSize) {
    const toast = document.createElement('div');
    toast.id = 'screenr-processing-toast';
    const sizeMB = (totalSize / 1024 / 1024).toFixed(1);
    toast.innerHTML = `
      <div style="
        position: fixed;
        top: 24px;
        right: 24px;
        z-index: 2147483647;
        background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%);
        color: #e0e0e0;
        padding: 16px 24px;
        border-radius: 12px;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        font-size: 14px;
        box-shadow: 0 8px 32px rgba(0,0,0,0.4), 0 0 0 1px rgba(255,255,255,0.08);
        display: flex;
        align-items: center;
        gap: 12px;
        animation: screenr-toastIn 0.4s cubic-bezier(0.34, 1.56, 0.64, 1);
        max-width: 360px;
      ">
        <div style="
          width: 24px; height: 24px;
          border: 3px solid rgba(255,255,255,0.15);
          border-top-color: #10B981;
          border-radius: 50%;
          animation: screenr-spin 0.8s linear infinite;
          flex-shrink: 0;
        "></div>
        <div>
          <div style="font-weight: 600; color: #fff;">Processing video…</div>
          <div style="font-size: 12px; color: #9ca3af; margin-top: 2px;">
            ${sizeMB} MB — This may take a moment
          </div>
        </div>
      </div>
    `;

    // Add toast animation keyframes if not already present
    if (!document.getElementById('screenr-toast-styles')) {
      const style = document.createElement('style');
      style.id = 'screenr-toast-styles';
      style.textContent = `
        @keyframes screenr-toastIn {
          from { opacity: 0; transform: translateY(-12px) scale(0.95); }
          to   { opacity: 1; transform: translateY(0) scale(1); }
        }
        @keyframes screenr-toastOut {
          from { opacity: 1; transform: translateY(0) scale(1); }
          to   { opacity: 0; transform: translateY(-12px) scale(0.95); }
        }
      `;
      document.head.appendChild(style);
    }

    document.body.appendChild(toast);
    return toast;
  }

  function removeProcessingToast(toast) {
    if (!toast) return;
    const inner = toast.firstElementChild;
    if (inner) {
      inner.style.animation = 'screenr-toastOut 0.3s ease forwards';
    }
    setTimeout(() => {
      toast.remove();
    }, 350);
  }

  /* ════════════════════════════════════════════════════════
     Stop Recording
     ════════════════════════════════════════════════════════ */

  async function stopRecording() {
    // Guard against double-stop calls
    if (!isRecording && !mediaRecorder) return;

    isRecording = false;
    isInitializing = false;

    // Stop timer
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }

    // Stop animation loop FIRST (stops canvas drawing)
    if (animationFrameId) {
      cancelAnimationFrame(animationFrameId);
      animationFrameId = null;
    }

    // Remove PiP overlay immediately (visual feedback that stop was received)
    if (pipOverlay) {
      pipOverlay.remove();
      pipOverlay = null;
    }

    // Remove compositing canvas
    if (compositeCanvas) {
      compositeCanvas.remove();
      compositeCanvas = null;
      compositeCtx = null;
    }

    // Clean up video elements
    screenVideo = null;
    cameraVideo = null;

    // ── CRITICAL: Stop MediaRecorder FIRST and WAIT for onstop ──
    // MediaRecorder.stop() is async — it needs to flush remaining
    // data chunks before the onstop callback fires. We MUST NOT
    // stop the underlying streams or AudioContext until after
    // the MediaRecorder has finished, or it will hang/lose data.
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      console.log('[ScreenR] Stopping MediaRecorder, waiting for data flush...');
      mediaRecorder.stop();

      // Wait for the onstop promise to resolve (download complete)
      if (_recorderStopPromise) {
        try {
          await _recorderStopPromise;
        } catch (e) {
          console.error('[ScreenR] Error waiting for recorder stop:', e);
        }
        _recorderStopPromise = null;
      }
      console.log('[ScreenR] MediaRecorder stopped and data flushed.');
    }

    // ── NOW safe to tear down streams and audio ──

    // Close AudioContext
    if (audioContext) {
      try { audioContext.close(); } catch (e) {}
      audioContext = null;
    }

    // Stop desktop mic
    if (desktopMicStream) {
      desktopMicStream.getTracks().forEach(t => t.stop());
      desktopMicStream = null;
    }

    // Stop screen stream (stops the browser's "sharing" indicator)
    if (screenStream) {
      screenStream.getTracks().forEach(t => t.stop());
      screenStream = null;
    }

    // Stop camera stream
    if (cameraStream) {
      cameraStream.getTracks().forEach(t => t.stop());
      cameraStream = null;
    }

    // Notify background
    chrome.runtime.sendMessage({ action: 'recording-stopped' });

    // Full cleanup
    cleanup();
  }

  /* ════════════════════════════════════════════════════════
     Integrated Webcam
     ════════════════════════════════════════════════════════ */

  async function startIntegratedCamera() {
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 }
        },
        audio: (config.includeAudio && config.micSource === 'desktop') ? {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        } : false
      });

      showPipOverlay(cameraStream);
      console.log('[ScreenR] Integrated camera connected');

    } catch (err) {
      console.error('[ScreenR] Webcam error:', err);
      if (err.name === 'NotAllowedError') {
        notifyError('Camera permission denied. Please allow camera access.');
      } else {
        notifyError('Failed to access webcam: ' + err.message);
      }
    }
  }

  /* ════════════════════════════════════════════════════════
     WebRTC — Mobile Camera Connection
     ════════════════════════════════════════════════════════ */

  function connectSignaling() {
    const serverUrl = config.serverUrl || 'http://localhost:3000';
    const wsUrl = serverUrl.replace(/^http/, 'ws');

    console.log(`[ScreenR] Connecting to signaling server: ${wsUrl}`);

    ws = new WebSocket(wsUrl);

    ws.onopen = () => {
      console.log('[ScreenR] Signaling connected');
      ws.send(JSON.stringify({
        type: 'join',
        roomId: config.roomId,
        clientType: 'desktop'
      }));
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (e) {
        return;
      }
      handleSignalingMessage(msg);
    };

    ws.onclose = () => {
      console.log('[ScreenR] Signaling disconnected');
    };

    ws.onerror = (err) => {
      console.error('[ScreenR] Signaling error');
      notifyError('Failed to connect to signaling server');
    };
  }

  function handleSignalingMessage(msg) {
    switch (msg.type) {
      case 'peer-joined':
        if (msg.clientType === 'mobile') {
          console.log('[ScreenR] Mobile peer joined — creating offer');
          createPeerConnection();
          createAndSendOffer();
        }
        break;

      case 'signal':
        handleSignalData(msg.data);
        break;

      case 'peer-left':
        if (msg.clientType === 'mobile') {
          console.log('[ScreenR] Mobile peer left');
          handleMobileDisconnect();
        }
        break;

      case 'waiting':
        console.log('[ScreenR] Waiting for mobile peer…');
        break;
    }
  }

  function createPeerConnection() {
    if (peerConnection) {
      peerConnection.close();
    }

    peerConnection = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    // Receive video and audio tracks from mobile
    peerConnection.addTransceiver('video', { direction: 'recvonly' });
    peerConnection.addTransceiver('audio', { direction: 'recvonly' });

    peerConnection.ontrack = (event) => {
      console.log('[ScreenR] Received remote camera track');
      cameraStream = event.streams[0] || new MediaStream([event.track]);
      showPipOverlay(cameraStream);

      // If already compositing, update the camera video element
      if (compositeCanvas && !cameraVideo) {
        createCameraVideoElement();
      }
    };

    peerConnection.onicecandidate = (event) => {
      if (event.candidate && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'signal',
          roomId: config.roomId,
          data: {
            type: 'ice-candidate',
            candidate: event.candidate.toJSON()
          }
        }));
      }
    };

    peerConnection.onconnectionstatechange = () => {
      console.log(`[ScreenR] WebRTC state: ${peerConnection.connectionState}`);
      if (peerConnection.connectionState === 'failed') {
        notifyError('WebRTC connection failed. Try re-scanning the QR code.');
      }
    };
  }

  async function createAndSendOffer() {
    try {
      const offer = await peerConnection.createOffer();
      await peerConnection.setLocalDescription(offer);

      ws.send(JSON.stringify({
        type: 'signal',
        roomId: config.roomId,
        data: {
          type: 'offer',
          sdp: peerConnection.localDescription.toJSON()
        }
      }));
      console.log('[ScreenR] Sent offer to mobile');
    } catch (err) {
      console.error('[ScreenR] Offer creation failed:', err);
      notifyError('Failed to create WebRTC offer: ' + err.message);
    }
  }

  async function handleSignalData(data) {
    try {
      switch (data.type) {
        case 'answer':
          console.log('[ScreenR] Received answer from mobile');
          await peerConnection.setRemoteDescription(new RTCSessionDescription(data.sdp));
          break;

        case 'ice-candidate':
          if (peerConnection && data.candidate) {
            await peerConnection.addIceCandidate(new RTCIceCandidate(data.candidate));
          }
          break;

        default:
          console.warn('[ScreenR] Unknown signal type:', data.type);
      }
    } catch (err) {
      console.error('[ScreenR] Signal handling error:', err);
    }
  }

  function handleMobileDisconnect() {
    // Remove PiP overlay
    if (pipOverlay) {
      pipOverlay.style.transition = 'all 0.3s ease';
      pipOverlay.style.opacity = '0';
      pipOverlay.style.transform = 'scale(0.5)';
      setTimeout(() => {
        if (pipOverlay) pipOverlay.remove();
        pipOverlay = null;
      }, 300);
    }

    cameraStream = null;
    cameraVideo = null;

    if (peerConnection) {
       peerConnection.close();
       peerConnection = null;
    }
  }

  /* ════════════════════════════════════════════════════════
     PiP Overlay (Draggable Circular Camera Preview)
     ════════════════════════════════════════════════════════ */

  function showPipOverlay(stream) {
    // Remove existing
    if (pipOverlay) pipOverlay.remove();

    pipOverlay = document.createElement('div');
    pipOverlay.id = 'screenr-pip-overlay';

    // Skeleton (shown until video loads)
    const skeleton = document.createElement('div');
    skeleton.className = 'screenr-pip-skeleton';
    pipOverlay.appendChild(skeleton);

    // Video element
    const video = document.createElement('video');
    video.srcObject = stream;
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true;

    video.addEventListener('loadeddata', () => {
      skeleton.remove();
    });

    video.play().catch(() => {});
    pipOverlay.appendChild(video);

    document.body.appendChild(pipOverlay);

    // Make draggable
    makeDraggable(pipOverlay);



    // Monitor track state for skeleton fallback
    const track = stream.getVideoTracks()[0];
    if (track) {
      track.addEventListener('ended', () => {
        if (pipOverlay && !pipOverlay.querySelector('.screenr-pip-skeleton')) {
          const skel = document.createElement('div');
          skel.className = 'screenr-pip-skeleton';
          pipOverlay.insertBefore(skel, pipOverlay.firstChild);
        }
      });
    }
  }

  function makeDraggable(element) {
    let isDragging = false;
    let startX, startY, initialLeft, initialTop;

    element.addEventListener('pointerdown', (e) => {
      isDragging = true;
      startX = e.clientX;
      startY = e.clientY;

      const rect = element.getBoundingClientRect();
      initialLeft = rect.left;
      initialTop = rect.top;

      element.style.transition = 'none';
      element.style.cursor = 'grabbing';
      element.setPointerCapture(e.pointerId);

      e.preventDefault();
    });

    element.addEventListener('pointermove', (e) => {
      if (!isDragging) return;

      const dx = e.clientX - startX;
      const dy = e.clientY - startY;

      let newLeft = initialLeft + dx;
      let newTop = initialTop + dy;

      // Constrain to viewport
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      newLeft = Math.max(0, Math.min(newLeft, vw - PIP_SIZE));
      newTop = Math.max(0, Math.min(newTop, vh - PIP_SIZE));

      element.style.left = newLeft + 'px';
      element.style.top = newTop + 'px';
      element.style.bottom = 'auto';
      element.style.right = 'auto';
    });

    element.addEventListener('pointerup', (e) => {
      isDragging = false;
      element.style.transition = 'box-shadow 0.3s ease, border-color 0.3s ease';
      element.style.cursor = 'grab';
      element.releasePointerCapture(e.pointerId);
    });
  }

  /* ════════════════════════════════════════════════════════
     Error & Notification Helpers
     ════════════════════════════════════════════════════════ */

  function notifyError(message) {
    console.error('[ScreenR] Error:', message);
    chrome.runtime.sendMessage({
      action: 'recording-error',
      error: message
    });
  }

  /* ════════════════════════════════════════════════════════
     Full Cleanup
     ════════════════════════════════════════════════════════ */

  function cleanup() {
    // Stop recording if active
    if (isRecording) {
      isRecording = false;
      if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        try { mediaRecorder.stop(); } catch (e) {}
      }
    }

    // Stop timer
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }

    // Stop animation
    if (animationFrameId) {
      cancelAnimationFrame(animationFrameId);
      animationFrameId = null;
    }

    // Stop streams
    if (screenStream) {
      screenStream.getTracks().forEach(t => t.stop());
      screenStream = null;
    }
    if (cameraStream) {
      cameraStream.getTracks().forEach(t => t.stop());
      cameraStream = null;
    }
    if (desktopMicStream) {
      desktopMicStream.getTracks().forEach(t => t.stop());
      desktopMicStream = null;
    }

    // Close AudioContext
    if (audioContext) {
      try { audioContext.close(); } catch (e) {}
      audioContext = null;
    }

    // Close WebRTC
    if (peerConnection) {
      peerConnection.close();
      peerConnection = null;
    }

    // Close signaling
    if (ws) {
      ws.close(1000, 'Cleanup');
      ws = null;
    }

    // Remove DOM elements

    if (pipOverlay) { pipOverlay.remove(); pipOverlay = null; }
    if (compositeCanvas) { compositeCanvas.remove(); compositeCanvas = null; }

    // Remove injected styles
    const styles = document.getElementById('screenr-injected-styles');
    if (styles) styles.remove();

    // Clean up references
    compositeCtx = null;
    screenVideo = null;
    cameraVideo = null;
    mediaRecorder = null;
    recordedChunks = [];

    // NOTE: Do NOT reset window.__screenR_active here.
    // The message listener from the first injection persists and handles
    // subsequent recordings. Resetting the flag would allow content.js
    // to be re-injected, creating DUPLICATE listeners that cause
    // multiple screen pickers, camera overlays, and video downloads.

    console.log('[ScreenR] Cleanup complete');
  }

})();
