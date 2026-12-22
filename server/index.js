// Family Boggle — Hardened HTTP + WebSocket + WebRTC Signaling Server
// Runs cleanly on Synology NAS (Docker + Cloudflare Tunnel) or locally.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { BoggleDictionary } from './dictionary.js';
import { ScoreStore } from './score-store.js';
import { BoggleRoomManager } from './room-manager.js';
import { GeminiBoggleAI } from './gemini-ai.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const SHARED_DIR = path.join(ROOT_DIR, 'shared');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function isOriginAllowed(req, extraAllowedOrigins) {
  const origin = req.headers.origin;
  if (!origin) return false;
  if (extraAllowedOrigins.size > 0 && extraAllowedOrigins.has(origin)) return true;

  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }

  const forwardedHost = String(req.headers['x-forwarded-host'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const directHost = String(req.headers.host || '').trim().toLowerCase();
  const originHost = parsed.host.toLowerCase();

  if (forwardedHost && originHost === forwardedHost) return true;
  if (directHost && originHost === directHost) return true;

  const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
  if (localHosts.has(parsed.hostname.toLowerCase())) {
    const reqPort = directHost.includes(':') ? directHost.split(':').pop() : '';
    const originPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    if (!reqPort || reqPort === originPort) return true;
  }
  return false;
}

function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function createBoggleServer(options = {}) {
  const port = Number(options.port ?? process.env.PORT ?? 3001);
  const host = options.host ?? process.env.HOST ?? '0.0.0.0';
  const dataDir = options.dataDir ?? process.env.DATA_DIR ?? path.join(ROOT_DIR, 'data');
  const familyPasscode = options.familyPasscode ?? process.env.FAMILY_PASSCODE ?? '';
  const geminiApiKey = options.geminiApiKey ?? process.env.GEMINI_API_KEY ?? '';
  const geminiModel = options.geminiModel ?? process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';
  const maxConnections = Math.max(4, Number(options.maxConnections ?? process.env.MAX_CONNECTIONS ?? 60));
  const maxConnectionsPerIp = Math.max(2, Number(options.maxConnectionsPerIp ?? process.env.MAX_CONNECTIONS_PER_IP ?? 12));
  const maxRooms = Math.max(1, Number(options.maxRooms ?? process.env.MAX_ROOMS ?? 20));
  const extraAllowedOrigins = new Set(
    String(options.allowedOrigins ?? process.env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );

  const dictionary = options.dictionary ?? new BoggleDictionary();
  const scoreStore = new ScoreStore(dataDir);
  const geminiAI =
    options.geminiAI ??
    new GeminiBoggleAI({ apiKey: geminiApiKey, model: geminiModel });
  const roomManager = new BoggleRoomManager({
    dictionary,
    scoreStore,
    serverPasscode: familyPasscode,
    maxRooms,
    roomTtlMs: options.roomTtlMs,
  });
  const ipConnectionCounts = new Map();
  const indexHtmlPath = path.join(PUBLIC_DIR, 'index.html');

  const setCommonHeaders = (res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    // Allow camera, microphone & fullscreen on same-origin for WebRTC video chat & Full Screen mode
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), fullscreen=(self), geolocation=()');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  };

  const server = http.createServer(async (req, res) => {
    setCommonHeaders(res);

    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(reqUrl.pathname);

    // Host-only Gemini Flash AI endpoints (Audio Transcription & Paper Photo OCR)
    if (req.method === 'POST' && (pathname === '/api/ai/transcribe' || pathname === '/api/ai/scan-paper')) {
      const sendJson = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(obj));
      };

      if (!isOriginAllowed(req, extraAllowedOrigins)) {
        sendJson(403, { error: 'Forbidden origin.' });
        return;
      }
      if (!geminiAI.isEnabled()) {
        sendJson(503, { error: 'AI Assistant is not configured yet (set GEMINI_API_KEY on your server).' });
        return;
      }

      let body;
      try {
        body = await readJsonBody(req, 8 * 1024 * 1024);
      } catch (err) {
        sendJson(err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { error: 'Invalid or oversized payload.' });
        return;
      }

      const kind = pathname === '/api/ai/transcribe' ? 'audio' : 'photo';
      const auth = roomManager.authorizeAiRequest({
        roomCode: body.roomCode,
        clientId: body.clientId,
        sessionSecret: body.sessionSecret,
        targetPlayerId: body.targetPlayerId,
        kind,
      });
      if (!auth.ok) {
        sendJson(auth.status, { error: auth.error });
        return;
      }

      try {
        let words = [];
        if (kind === 'audio') {
          if (typeof body.audioBase64 !== 'string' || body.audioBase64.length < 32) {
            sendJson(400, { error: 'Audio clip is empty.' });
            return;
          }
          words = await geminiAI.transcribeAudio({
            base64Audio: body.audioBase64,
            mimeType: typeof body.mimeType === 'string' ? body.mimeType.split(';')[0] : 'audio/webm',
            boardLetters: auth.room.board?.letters,
            minWordLength: auth.room.rules.minWordLength,
          });
          const added = roomManager.addAiWords(auth.room, auth.target, words, 'AI Audio');
          sendJson(200, { ok: true, words, added });
        } else {
          if (typeof body.imageBase64 !== 'string' || body.imageBase64.length < 32) {
            sendJson(400, { error: 'Image is empty.' });
            return;
          }
          words = await geminiAI.scanPaperImage({
            base64Image: body.imageBase64,
            mimeType: typeof body.mimeType === 'string' ? body.mimeType : 'image/jpeg',
            boardLetters: auth.room.board?.letters,
            minWordLength: auth.room.rules.minWordLength,
          });
          const added = roomManager.addAiWords(auth.room, auth.target, words, 'AI Paper Scan');
          sendJson(200, { ok: true, words, added });
        }
      } catch (err) {
        sendJson(502, { error: err.message || 'Gemini AI request failed.' });
      }
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    if (pathname === '/health') {
      const stats = roomManager.getStats();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, aiEnabled: geminiAI.isEnabled(), ...stats, uptimeSeconds: Math.floor(process.uptime()) }));
      return;
    }

    if (pathname === '/api/config') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          requiresServerPasscode: Boolean(familyPasscode),
          aiEnabled: geminiAI.isEnabled(),
          dictionaryWords: dictionary.size,
          publicRooms: roomManager.listPublicRooms(),
        })
      );
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      try {
        const template = fs.readFileSync(indexHtmlPath, 'utf8');
        const nonce = crypto.randomBytes(16).toString('base64');
        const html = template.replaceAll('{{CSP_NONCE}}', nonce);
        const csp = [
          "default-src 'self'",
          `script-src 'nonce-${nonce}' 'self'`,
          "style-src 'self'",
          "img-src 'self' data: blob:",
          "media-src 'self' blob:",
          "connect-src 'self' ws: wss:",
          "object-src 'none'",
          "base-uri 'none'",
          "frame-ancestors 'none'",
          "form-action 'self'",
        ].join('; ');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': csp,
          'Cache-Control': 'no-cache',
        });
        res.end(req.method === 'HEAD' ? undefined : html);
      } catch {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Failed to load application.');
      }
      return;
    }

    let baseDir = PUBLIC_DIR;
    let relPath = pathname.replace(/^\/+/, '');
    if (pathname.startsWith('/shared/')) {
      baseDir = SHARED_DIR;
      relPath = pathname.slice('/shared/'.length);
    }

    const resolved = path.resolve(baseDir, relPath);
    if (!resolved.startsWith(baseDir + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    fs.stat(resolved, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(resolved).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store, max-age=0',
      });
      if (req.method === 'HEAD') res.end();
      else fs.createReadStream(resolved).pipe(res);
    });
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024, // 64KB (plenty for WebRTC SDP offers/answers + game messages)
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});

    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (reqUrl.pathname !== '/ws') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }

    if (!isOriginAllowed(req, extraAllowedOrigins)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }

    const clientIp = getClientIp(req);
    const currentIpCount = ipConnectionCounts.get(clientIp) || 0;
    if (wss.clients.size >= maxConnections || currentIpCount >= maxConnectionsPerIp) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.clientIp = clientIp;
      ipConnectionCounts.set(clientIp, currentIpCount + 1);
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.msgWindowStart = Date.now();
    ws.msgCountInWindow = 0;

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      const ip = ws.clientIp;
      if (ip) {
        const next = (ipConnectionCounts.get(ip) || 1) - 1;
        if (next <= 0) ipConnectionCounts.delete(ip);
        else ipConnectionCounts.set(ip, next);
      }
      roomManager.handleDisconnect(ws);
    };

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (data) => {
      const now = Date.now();
      if (now - ws.msgWindowStart >= 1000) {
        ws.msgWindowStart = now;
        ws.msgCountInWindow = 0;
      }
      ws.msgCountInWindow += 1;
      if (ws.msgCountInWindow > 80) {
        ws.close(1008, 'Rate limit exceeded');
        return;
      }
      roomManager.handleMessage(ws, data.toString());
    });

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 25_000);
  heartbeat.unref?.();

  server.on('close', () => {
    clearInterval(heartbeat);
    roomManager.destroy();
    wss.close();
  });

  return {
    server,
    wss,
    dictionary,
    roomManager,
    scoreStore,
    listen() {
      return new Promise((resolve) => {
        server.listen(port, host, () => resolve(server.address()));
      });
    },
    close() {
      return new Promise((resolve) => {
        for (const ws of wss.clients) ws.terminate();
        server.close(() => resolve());
      });
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const app = createBoggleServer();
  app.listen().then((addr) => {
    const port = typeof addr === 'object' && addr ? addr.port : 3001;
    console.log(`Family Boggle Server listening on http://localhost:${port} (${app.dictionary.size.toLocaleString()} dictionary words loaded)`);
  });
}
