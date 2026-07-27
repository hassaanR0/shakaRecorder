/**
 * ═══════════════════════════════════════════════════════════
 * ScreenR — Signaling Server
 * Express HTTP + HTTPS + WebSocket server for WebRTC signaling
 *
 * HTTPS is required because mobile browsers need a secure context
 * to access the camera via getUserMedia.
 * ═══════════════════════════════════════════════════════════
 */

const express = require('express');
const http = require('http');
const https = require('https');
const { WebSocketServer } = require('ws');
const path = require('path');
const fs = require('fs');
const os = require('os');
const cors = require('cors');
const selfsigned = require('selfsigned');

const HTTP_PORT = process.env.PORT || 3000;
const HTTPS_PORT = process.env.HTTPS_PORT || 3443;
const CERTS_DIR = path.join(__dirname, 'certs');

/* ════════════════════════════════════════════════════════════
   SSL Certificate (self-signed, auto-generated)
   ════════════════════════════════════════════════════════════ */

async function getOrCreateCerts() {
  const certPath = path.join(CERTS_DIR, 'cert.pem');
  const keyPath = path.join(CERTS_DIR, 'key.pem');

  // Reuse existing certs if they exist
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    console.log('  🔒 Using existing SSL certificates');
    return {
      cert: fs.readFileSync(certPath, 'utf-8'),
      key: fs.readFileSync(keyPath, 'utf-8')
    };
  }

  // Generate new self-signed certificate
  console.log('  🔒 Generating self-signed SSL certificate…');
  const lanIP = getLanIP();

  const attrs = [{ name: 'commonName', value: 'Shaka Recorder Local Dev' }];
  const opts = {
    keySize: 2048,
    days: 365,
    algorithm: 'sha256',
    extensions: [
      { name: 'subjectAltName', altNames: [
        { type: 2, value: 'localhost' },       // DNS
        { type: 7, ip: '127.0.0.1' },          // IP
        { type: 7, ip: lanIP },                 // LAN IP
      ]}
    ]
  };

  // selfsigned.generate() returns a Promise in newer versions
  const pems = await selfsigned.generate(attrs, opts);

  // Save certs for reuse
  if (!fs.existsSync(CERTS_DIR)) {
    fs.mkdirSync(CERTS_DIR, { recursive: true });
  }
  fs.writeFileSync(certPath, pems.cert);
  fs.writeFileSync(keyPath, pems.private);
  console.log('  🔒 SSL certificates saved to certs/');

  return { cert: pems.cert, key: pems.private };
}

/* ════════════════════════════════════════════════════════════
   Express App
   ════════════════════════════════════════════════════════════ */

const app = express();

/* ── Middleware ──────────────────────────────────────────── */
app.use(cors());
app.use(express.json());

/* ── Serve mobile client ────────────────────────────────── */
// IMPORTANT: The explicit route MUST come before express.static
// so that /mobile?room=xxx is handled by our route (which preserves
// query params), rather than by static middleware (which redirects
// /mobile → /mobile/ and strips query parameters).
app.get('/mobile', (req, res) => {
  // Ensure path ends with a trailing slash so that relative assets (style.css, app.js)
  // resolve correctly to /mobile/style.css instead of /style.css
  const basePath = req.originalUrl.split('?')[0];
  if (!basePath.endsWith('/')) {
    const query = req.originalUrl.slice(basePath.length);
    const redirectPath = `${basePath}/${query}`;
    if (!req.secure && req.hostname !== 'localhost') {
      return res.redirect(301, `https://${req.hostname}:${HTTPS_PORT}${redirectPath}`);
    }
    return res.redirect(301, redirectPath);
  }

  // If accessed over HTTP, redirect to HTTPS so camera works
  if (!req.secure && req.hostname !== 'localhost') {
    const httpsUrl = `https://${req.hostname}:${HTTPS_PORT}${req.originalUrl}`;
    return res.redirect(httpsUrl);
  }
  res.sendFile(path.join(__dirname, '..', 'mobile-client', 'index.html'));
});
app.use('/mobile', express.static(path.join(__dirname, '..', 'mobile-client')));

/* ── API: Get server network info ───────────────────────── */
app.get('/api/info', (req, res) => {
  const lanIP = getLanIP();
  res.json({
    ip: lanIP,
    port: HTTP_PORT,
    httpsPort: HTTPS_PORT,
    uptime: process.uptime(),
    rooms: rooms.size
  });
});

/* ── API: Check room status (for popup polling) ─────────── */
app.get('/api/room/:roomId', (req, res) => {
  const room = rooms.get(req.params.roomId);
  if (!room) {
    return res.json({ exists: false, desktop: false, mobile: false });
  }
  res.json({
    exists: true,
    desktop: !!room.desktop,
    mobile: !!room.mobile
  });
});

/* ════════════════════════════════════════════════════════════
   Room Management
   ════════════════════════════════════════════════════════════ */

/**
 * In-memory room store
 * Map<roomId, { desktop: WebSocket | null, mobile: WebSocket | null }>
 */
const rooms = new Map();

/**
 * Get or create a room by ID
 */
function getOrCreateRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, { desktop: null, mobile: null });
    console.log(`  ✦ Room created: ${roomId.slice(0, 8)}…`);
  }
  return rooms.get(roomId);
}

/**
 * Purge a room if both clients have disconnected
 */
function purgeIfEmpty(roomId) {
  const room = rooms.get(roomId);
  if (room && !room.desktop && !room.mobile) {
    rooms.delete(roomId);
    console.log(`  ✦ Room purged:  ${roomId.slice(0, 8)}… (empty)`);
  }
}

/**
 * Safely send JSON to a WebSocket client
 */
function safeSend(ws, data) {
  if (ws && ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

/* ════════════════════════════════════════════════════════════
   WebSocket Signaling (shared handler for both HTTP and HTTPS)
   ════════════════════════════════════════════════════════════ */

function setupWebSocket(wss) {
  wss.on('connection', (ws, req) => {
    const clientIP = req.socket.remoteAddress;
    let clientRoomId = null;
    let clientType = null;

    console.log(`⚡ Client connected from ${clientIP}`);

    /* ── Heartbeat ─────────────────────────────────────────── */
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    /* ── Message handler ───────────────────────────────────── */
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch (err) {
        safeSend(ws, { type: 'error', message: 'Invalid JSON payload' });
        return;
      }

      switch (msg.type) {

        /* ── Join a room ───────────────────────────────────── */
        case 'join': {
          const { roomId, clientType: ct } = msg;

          if (!roomId || !ct || !['desktop', 'mobile'].includes(ct)) {
            safeSend(ws, { type: 'error', message: 'Invalid join: need roomId and clientType (desktop|mobile)' });
            return;
          }

          // Leave previous room if re-joining
          if (clientRoomId) {
            leaveRoom(ws, clientRoomId, clientType);
          }

          clientRoomId = roomId;
          clientType = ct;
          const room = getOrCreateRoom(roomId);

          // Replace existing client of same type (if reconnecting)
          if (room[ct] && room[ct] !== ws) {
            safeSend(room[ct], { type: 'replaced', message: 'Another client took your slot' });
            room[ct].close(1000, 'Replaced by new connection');
          }

          room[ct] = ws;
          console.log(`  → ${ct} joined room ${roomId.slice(0, 8)}…`);

          // Notify both peers about each other
          const peerType = ct === 'desktop' ? 'mobile' : 'desktop';
          if (room[peerType]) {
            safeSend(room[peerType], { type: 'peer-joined', clientType: ct });
            safeSend(ws, { type: 'peer-joined', clientType: peerType });
            console.log(`  🤝 Room ${roomId.slice(0, 8)}… — both peers connected`);
          } else {
            safeSend(ws, { type: 'waiting', message: `Waiting for ${peerType} to join…` });
          }
          break;
        }

        /* ── Relay signaling data ──────────────────────────── */
        case 'signal': {
          const { roomId, data } = msg;

          if (!roomId || !data) {
            safeSend(ws, { type: 'error', message: 'Invalid signal: need roomId and data' });
            return;
          }

          const room = rooms.get(roomId);
          if (!room) {
            safeSend(ws, { type: 'error', message: 'Room not found' });
            return;
          }

          // Forward to the opposite peer
          const peerType = clientType === 'desktop' ? 'mobile' : 'desktop';
          if (room[peerType]) {
            safeSend(room[peerType], { type: 'signal', data });
          } else {
            safeSend(ws, { type: 'error', message: `No ${peerType} peer in room` });
          }
          break;
        }

        /* ── Explicit leave ────────────────────────────────── */
        case 'leave': {
          if (clientRoomId) {
            leaveRoom(ws, clientRoomId, clientType);
            clientRoomId = null;
            clientType = null;
          }
          break;
        }

        default:
          safeSend(ws, { type: 'error', message: `Unknown message type: ${msg.type}` });
      }
    });

    /* ── Disconnect handler ────────────────────────────────── */
    ws.on('close', (code, reason) => {
      console.log(`⚡ Client disconnected (${clientType || 'unknown'}) code=${code}`);
      if (clientRoomId && clientType) {
        leaveRoom(ws, clientRoomId, clientType);
      }
    });

    /* ── Error handler ─────────────────────────────────────── */
    ws.on('error', (err) => {
      console.error(`  ✗ WebSocket error: ${err.message}`);
    });
  });
}

/**
 * Remove a client from their room and notify the peer
 */
function leaveRoom(ws, roomId, type) {
  const room = rooms.get(roomId);
  if (!room) return;

  if (room[type] === ws) {
    room[type] = null;
    console.log(`  ← ${type} left room ${roomId.slice(0, 8)}…`);

    // Notify the remaining peer
    const peerType = type === 'desktop' ? 'mobile' : 'desktop';
    safeSend(room[peerType], { type: 'peer-left', clientType: type });

    purgeIfEmpty(roomId);
  }
}

/* ── Heartbeat interval (detect stale connections) ──────── */
function startHeartbeat(wss) {
  const interval = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (!ws.isAlive) {
        console.log('  ✗ Terminating stale connection');
        return ws.terminate();
      }
      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);

  wss.on('close', () => clearInterval(interval));
}

/* ════════════════════════════════════════════════════════════
   Utilities
   ════════════════════════════════════════════════════════════ */

/**
 * Detect the machine's LAN IPv4 address
 */
function getLanIP() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '127.0.0.1';
}

/* ════════════════════════════════════════════════════════════
   Start Servers (HTTP + HTTPS)
   ════════════════════════════════════════════════════════════ */

async function main() {
  const sslCerts = await getOrCreateCerts();

  // HTTP Server (for desktop extension / API)
  const httpServer = http.createServer(app);
  const wssHttp = new WebSocketServer({ server: httpServer });
  setupWebSocket(wssHttp);
  startHeartbeat(wssHttp);

  // HTTPS Server (for mobile client — required for camera access)
  const httpsServer = https.createServer({
    cert: sslCerts.cert,
    key: sslCerts.key
  }, app);
  const wssHttps = new WebSocketServer({ server: httpsServer });
  setupWebSocket(wssHttps);
  startHeartbeat(wssHttps);

  httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
    httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
      const lanIP = getLanIP();
      console.log('');
      console.log('  ╔══════════════════════════════════════════════════╗');
      console.log('  ║       🟢  Shaka Recorder Signaling Server         ║');
      console.log('  ╟──────────────────────────────────────────────────╢');
      console.log(`  ║  HTTP:    http://localhost:${HTTP_PORT}`.padEnd(53) + '║');
      console.log(`  ║  HTTPS:   https://localhost:${HTTPS_PORT}`.padEnd(53) + '║');
      console.log(`  ║  Network: http://${lanIP}:${HTTP_PORT}`.padEnd(53) + '║');
      console.log(`  ║  Mobile:  https://${lanIP}:${HTTPS_PORT}/mobile`.padEnd(53) + '║');
      console.log('  ╟──────────────────────────────────────────────────╢');
      console.log('  ║  📱 Phone must accept the self-signed cert once  ║');
      console.log('  ╚══════════════════════════════════════════════════╝');
      console.log('');
    });
  });
}

main().catch(err => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
