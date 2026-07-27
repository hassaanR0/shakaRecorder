/**
 * ═══════════════════════════════════════════════════════════
 * ScreenR — Mobile Companion App
 * Captures mobile camera via getUserMedia, connects to the
 * signaling server via WebSocket, and streams video to the
 * desktop extension via WebRTC.
 * ═══════════════════════════════════════════════════════════
 */

(function () {
  'use strict';

  /* ── Configuration ────────────────────────────────────── */
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' }
  ];

  const CAMERA_CONSTRAINTS = {
    video: {
      facingMode: 'user',
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 }
    },
    audio: true
  };

  /* ── State ────────────────────────────────────────────── */
  let roomId = null;
  let ws = null;
  let peerConnection = null;
  let localStream = null;
  let currentFacingMode = 'user';
  let reconnectAttempts = 0;
  const MAX_RECONNECT_ATTEMPTS = 10;
  const RECONNECT_DELAY_MS = 2000;

  /* ── DOM Refs ─────────────────────────────────────────── */
  const videoEl = document.getElementById('localPreview');
  const cameraWrapper = document.getElementById('cameraWrapper');
  const cameraPlaceholder = document.getElementById('cameraPlaceholder');
  const cameraOverlay = document.getElementById('cameraOverlay');
  const qualityBadge = document.getElementById('qualityBadge');
  const statusSection = document.getElementById('statusSection');
  const connectingSpinner = document.getElementById('connectingSpinner');
  const statusTitle = document.getElementById('statusTitle');
  const statusSubtitle = document.getElementById('statusSubtitle');
  const permissionCard = document.getElementById('permissionCard');
  const requestCameraBtn = document.getElementById('requestCameraBtn');
  const permissionGuideCard = document.getElementById('permissionGuideCard');
  const tabIosBtn = document.getElementById('tabIosBtn');
  const tabAndroidBtn = document.getElementById('tabAndroidBtn');
  const iosInstructions = document.getElementById('iosInstructions');
  const androidInstructions = document.getElementById('androidInstructions');
  const errorContainer = document.getElementById('errorContainer');
  const errorTitle = document.getElementById('errorTitle');
  const errorText = document.getElementById('errorText');
  const retryBtn = document.getElementById('retryBtn');
  const switchCameraBtn = document.getElementById('switchCameraBtn');

  /* ════════════════════════════════════════════════════════
     Initialization
     ════════════════════════════════════════════════════════ */

  document.addEventListener('DOMContentLoaded', () => {
    // Parse room ID from URL
    const params = new URLSearchParams(window.location.search);
    roomId = params.get('room');

    // Bind retry button
    retryBtn.addEventListener('click', () => {
      hideError();
      startApp();
    });

    // Bind camera switch
    switchCameraBtn.addEventListener('click', switchCamera);

    // Bind manual camera permission request button
    requestCameraBtn.addEventListener('click', () => {
      startApp();
    });

    // Bind OS instruction tabs
    tabIosBtn.addEventListener('click', () => {
      tabIosBtn.style.background = 'var(--bg-surface)';
      tabIosBtn.style.color = 'white';
      tabAndroidBtn.style.background = 'rgba(255,255,255,0.05)';
      tabAndroidBtn.style.color = 'var(--text-secondary)';
      iosInstructions.classList.remove('hidden');
      androidInstructions.classList.add('hidden');
    });

    tabAndroidBtn.addEventListener('click', () => {
      tabAndroidBtn.style.background = 'var(--bg-surface)';
      tabAndroidBtn.style.color = 'white';
      tabIosBtn.style.background = 'rgba(255,255,255,0.05)';
      tabIosBtn.style.color = 'var(--text-secondary)';
      androidInstructions.classList.remove('hidden');
      iosInstructions.classList.add('hidden');
    });

    startApp();
  });

  async function startApp() {
    permissionGuideCard.classList.add('hidden');
    
    if (!roomId) {
      updateStatus('Camera Preview Mode', 'Test camera below. Scan QR to connect to desktop.');
    } else {
      updateStatus('Requesting camera access…', 'Please allow camera permission when prompted');
    }
    
    permissionCard.classList.remove('hidden');

    try {
      await startCamera();
      permissionCard.classList.add('hidden');
      if (roomId) {
        connectToServer();
      } else {
        connectingSpinner.classList.add('hidden');
        statusSubtitle.classList.add('connected');
        statusSubtitle.textContent = 'Camera active. To pair, scan the QR code from the ScreenR extension.';
      }
    } catch (err) {
      handleCameraError(err);
    }
  }

  /* ════════════════════════════════════════════════════════
     Camera
     ════════════════════════════════════════════════════════ */

  async function startCamera() {
    // Request camera access
    const constraints = {
      video: {
        facingMode: currentFacingMode,
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 }
      },
      audio: true
    };

    localStream = await navigator.mediaDevices.getUserMedia(constraints);

    // Display preview
    videoEl.srcObject = localStream;
    await videoEl.play();

    // Show camera UI
    cameraPlaceholder.classList.add('hidden');

    // Update quality badge with actual resolution
    const track = localStream.getVideoTracks()[0];
    const settings = track.getSettings();
    qualityBadge.textContent = `${settings.height || 720}p`;

    // Show switch camera button if multiple cameras available
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cameras = devices.filter(d => d.kind === 'videoinput');
      if (cameras.length > 1) {
        switchCameraBtn.classList.remove('hidden');
      }
    } catch (e) {
      // Ignore enumeration errors
    }

    updateStatus('Camera ready', 'Connecting to your desktop…');
  }

  async function switchCamera() {
    currentFacingMode = currentFacingMode === 'user' ? 'environment' : 'user';

    // Only stop video tracks — keep audio alive
    if (localStream) {
      localStream.getVideoTracks().forEach(t => t.stop());
    }

    try {
      // Save existing audio tracks
      const existingAudioTracks = localStream ? localStream.getAudioTracks() : [];

      // Only re-acquire video
      const newVideoStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: currentFacingMode,
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 }
        },
        audio: false
      });

      // Build new stream: new video + existing audio
      localStream = new MediaStream();
      newVideoStream.getVideoTracks().forEach(t => localStream.addTrack(t));
      existingAudioTracks.forEach(t => localStream.addTrack(t));

      videoEl.srcObject = localStream;
      await videoEl.play();

      // Update quality badge
      const track = localStream.getVideoTracks()[0];
      const settings = track.getSettings();
      qualityBadge.textContent = `${settings.height || 720}p`;

      // Replace video track in peer connection if active
      if (peerConnection) {
        const sender = peerConnection.getSenders().find(s => s.track && s.track.kind === 'video');
        if (sender) {
          await sender.replaceTrack(localStream.getVideoTracks()[0]);
        }
      }
    } catch (err) {
      console.error('Camera switch failed:', err);
      // Revert to previous
      currentFacingMode = currentFacingMode === 'user' ? 'environment' : 'user';
    }
  }

  function handleCameraError(err) {
    console.error('Camera error:', err);
    permissionCard.classList.add('hidden');

    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
      showError(
        'Camera Permission Denied',
        'ScreenR needs camera access to stream video to your desktop.'
      );
      permissionGuideCard.classList.remove('hidden');
    } else if (err.name === 'NotFoundError') {
      showError(
        'No Camera Found',
        'No camera was detected on this device. Please ensure your device has a working camera.'
      );
    } else if (err.name === 'NotReadableError') {
      showError(
        'Camera In Use',
        'Your camera is being used by another application. Please close other apps using the camera and try again.'
      );
    } else {
      showError(
        'Camera Error',
        `Failed to access camera: ${err.message}`
      );
    }
  }

  /* ════════════════════════════════════════════════════════
     WebSocket Signaling
     ════════════════════════════════════════════════════════ */

  function connectToServer() {
    // Determine WebSocket URL from current page location
    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProtocol}//${window.location.host}`;

    console.log(`[Signaling] Connecting to ${wsUrl}`);
    updateStatus('Connecting…', 'Establishing connection to signaling server');

    ws = new WebSocket(wsUrl);

    ws.onopen = () => {
      console.log('[Signaling] Connected');
      reconnectAttempts = 0;

      // Join the room as mobile client
      ws.send(JSON.stringify({
        type: 'join',
        roomId: roomId,
        clientType: 'mobile'
      }));

      updateStatus('Waiting for desktop…', 'Open the ScreenR extension and start recording');
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (e) {
        console.error('[Signaling] Invalid message:', event.data);
        return;
      }

      console.log('[Signaling] Received:', msg.type);
      handleSignalingMessage(msg);
    };

    ws.onclose = (event) => {
      console.log(`[Signaling] Disconnected (code=${event.code})`);

      if (event.code !== 1000 && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        reconnectAttempts++;
        const delay = RECONNECT_DELAY_MS * Math.min(reconnectAttempts, 5);
        console.log(`[Signaling] Reconnecting in ${delay}ms (attempt ${reconnectAttempts})`);
        updateStatus('Reconnecting…', `Attempt ${reconnectAttempts} of ${MAX_RECONNECT_ATTEMPTS}`);
        setTimeout(connectToServer, delay);
      } else if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        showError('Connection Lost', 'Unable to reconnect to the signaling server. Please scan the QR code again.');
      }
    };

    ws.onerror = (err) => {
      console.error('[Signaling] WebSocket error');
    };
  }

  function handleSignalingMessage(msg) {
    switch (msg.type) {
      case 'waiting':
        updateStatus('Waiting for desktop…', 'Open the ScreenR extension and click Start Recording');
        break;

      case 'peer-joined':
        if (msg.clientType === 'desktop') {
          updateStatus('Desktop connected!', 'Setting up video stream…');
          cameraWrapper.classList.add('connected');
          // Desktop will send an offer, we wait for it
        }
        break;

      case 'signal':
        handleSignalData(msg.data);
        break;

      case 'peer-left':
        if (msg.clientType === 'desktop') {
          updateStatus('Desktop disconnected', 'Waiting for desktop to reconnect…');
          cameraWrapper.classList.remove('connected');
          cameraOverlay.classList.add('hidden');
          cleanupPeerConnection();
        }
        break;

      case 'replaced':
        updateStatus('Session replaced', 'Another device took over this session');
        cleanup();
        break;

      case 'error':
        console.error('[Signaling] Server error:', msg.message);
        break;
    }
  }

  /* ════════════════════════════════════════════════════════
     WebRTC Peer Connection
     ════════════════════════════════════════════════════════ */

  function createPeerConnection() {
    if (peerConnection) {
      peerConnection.close();
    }

    peerConnection = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    // Add local camera track
    if (localStream) {
      for (const track of localStream.getTracks()) {
        peerConnection.addTrack(track, localStream);
      }
    }

    // ICE candidate handler
    peerConnection.onicecandidate = (event) => {
      if (event.candidate && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'signal',
          roomId: roomId,
          data: {
            type: 'ice-candidate',
            candidate: event.candidate.toJSON()
          }
        }));
      }
    };

    // Connection state monitoring
    peerConnection.onconnectionstatechange = () => {
      console.log(`[WebRTC] Connection state: ${peerConnection.connectionState}`);

      switch (peerConnection.connectionState) {
        case 'connected':
          updateStatus('Streaming to desktop', 'Your camera is now being used as a webcam');
          statusSubtitle.classList.add('connected');
          cameraOverlay.classList.remove('hidden');
          connectingSpinner.classList.add('hidden');
          break;

        case 'disconnected':
          updateStatus('Connection interrupted', 'Attempting to restore…');
          statusSubtitle.classList.remove('connected');
          break;

        case 'failed':
          updateStatus('Connection failed', 'WebRTC connection could not be established');
          statusSubtitle.classList.remove('connected');
          cameraOverlay.classList.add('hidden');
          break;

        case 'closed':
          cameraOverlay.classList.add('hidden');
          statusSubtitle.classList.remove('connected');
          break;
      }
    };

    peerConnection.oniceconnectionstatechange = () => {
      console.log(`[WebRTC] ICE state: ${peerConnection.iceConnectionState}`);
    };

    return peerConnection;
  }

  async function handleSignalData(data) {
    try {
      switch (data.type) {
        case 'offer': {
          // Desktop sent an offer — create peer connection and answer
          console.log('[WebRTC] Received offer from desktop');
          createPeerConnection();

          await peerConnection.setRemoteDescription(new RTCSessionDescription(data.sdp));
          const answer = await peerConnection.createAnswer();
          await peerConnection.setLocalDescription(answer);

          ws.send(JSON.stringify({
            type: 'signal',
            roomId: roomId,
            data: {
              type: 'answer',
              sdp: peerConnection.localDescription.toJSON()
            }
          }));
          console.log('[WebRTC] Sent answer to desktop');
          break;
        }

        case 'answer': {
          // Shouldn't happen in normal flow (mobile doesn't send offers)
          console.log('[WebRTC] Received unexpected answer');
          if (peerConnection) {
            await peerConnection.setRemoteDescription(new RTCSessionDescription(data.sdp));
          }
          break;
        }

        case 'ice-candidate': {
          if (peerConnection && data.candidate) {
            try {
              await peerConnection.addIceCandidate(new RTCIceCandidate(data.candidate));
            } catch (err) {
              console.warn('[WebRTC] Failed to add ICE candidate:', err);
            }
          }
          break;
        }

        default:
          console.warn('[WebRTC] Unknown signal type:', data.type);
      }
    } catch (err) {
      console.error('[WebRTC] Signal handling error:', err);
      showError('Connection Error', 'Failed to establish video connection: ' + err.message);
    }
  }

  function cleanupPeerConnection() {
    if (peerConnection) {
      peerConnection.close();
      peerConnection = null;
    }
  }

  /* ════════════════════════════════════════════════════════
     UI Helpers
     ════════════════════════════════════════════════════════ */

  function updateStatus(title, subtitle) {
    statusTitle.textContent = title;
    statusSubtitle.textContent = subtitle;
    statusSection.classList.remove('hidden');
    connectingSpinner.classList.remove('hidden');
    errorContainer.classList.add('hidden');
  }

  function showError(title, text) {
    errorTitle.textContent = title;
    errorText.textContent = text;
    errorContainer.classList.remove('hidden');
    statusSection.classList.add('hidden');
    connectingSpinner.classList.add('hidden');
  }

  function hideError() {
    errorContainer.classList.add('hidden');
    statusSection.classList.remove('hidden');
  }

  /* ── Cleanup ──────────────────────────────────────────── */

  function cleanup() {
    cleanupPeerConnection();
    if (ws) {
      ws.close(1000, 'Cleanup');
      ws = null;
    }
    if (localStream) {
      localStream.getTracks().forEach(t => t.stop());
      localStream = null;
    }
  }

  // Cleanup on page unload
  window.addEventListener('beforeunload', cleanup);

  // Handle visibility changes (phone screen off/on)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && localStream) {
      // Check if tracks are still alive
      const videoTrack = localStream.getVideoTracks()[0];
      if (videoTrack && videoTrack.readyState === 'ended') {
        console.log('[Camera] Track ended, restarting camera');
        startCamera().then(() => {
          // Replace track in peer connection if active
          if (peerConnection) {
            const sender = peerConnection.getSenders().find(s => s.track?.kind === 'video');
            if (sender && localStream) {
              sender.replaceTrack(localStream.getVideoTracks()[0]);
            }
          }
        });
      }
    }
  });

})();
