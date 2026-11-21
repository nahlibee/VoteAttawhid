'use strict';
// HTTP: security headers, request checks, static files, and the listener that
// serves HTTPS and the http:// redirect on the same port.
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const isLoopback = (ip) => ip === '::1' || /^127\./.test(ip);

// A request from a web page of another site is refused, whatever it carries.
function foreignOrigin(req, allowed) {
  const origin = req.headers.origin;
  if (!origin || allowed.includes(origin)) return false;
  try {
    return new URL(origin).host !== req.headers.host;
  } catch {
    return true;
  }
}

// The last address added to X-Forwarded-For is the one the trusted proxy saw.
function clientIp(req, trustProxy) {
  const forwarded = trustProxy ? String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() : '';
  return (forwarded || String(req.socket.remoteAddress || 'unknown')).replace(/^::ffff:/, '');
}

function serveStatic(publicDir, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  let p;
  try { p = decodeURIComponent(req.url.split('?')[0]); } catch { res.writeHead(400).end(); return; }
  if (p.includes('\0')) { res.writeHead(400).end(); return; }
  if (p === '/') p = '/index.html';
  if (!path.extname(p)) p += '.html';
  const file = path.join(publicDir, path.normalize(p));
  if (!file.startsWith(publicDir + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found'); return; }
    res.writeHead(200, {
      'Content-Type': (TYPES[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8',
      'Cache-Control': 'no-cache',
    }).end(data);
  });
}

function sendJson(res, status, out) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(out));
}

function createHandler({ api, config }) {
  async function onApi(req, res, chunks) {
    let status = 200;
    let out;
    try {
      if (foreignOrigin(req, config.allowedOrigins)) { const e = new Error('طلب مرفوض'); e.status = 403; throw e; }
      // Only JSON is read, which a page of another site cannot send without being refused first.
      if (['POST', 'PUT', 'PATCH'].includes(req.method) && !/^application\/json\b/i.test(req.headers['content-type'] || '')) {
        const e = new Error('نوع الطلب غير مقبول'); e.status = 415; throw e;
      }
      const parsed = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      const ip = clientIp(req, config.trustProxy);
      // Behind a reverse proxy the address is the proxy's: it does not count as this computer.
      const isLocal = isLoopback(ip) && !req.headers['x-forwarded-for'] && !req.headers.forwarded;
      out = await api.handle({ method: req.method, path: req.url.split('?')[0], body, token: req.headers['x-token'], ip, isLocal });
    } catch (e) {
      status = e.status || (e instanceof SyntaxError ? 400 : 500);
      if (status === 500) console.error(e);
      out = { error: e.status ? e.message : 'خطأ في الخادم' };
    }
    sendJson(res, status, out);
  }

  return function onRequest(req, res) {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    if (!req.url.startsWith('/api/')) {
      try { serveStatic(config.publicDir, req, res); } catch (e) {
        console.error(e);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
      return;
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      if (tooLarge) return;
      size += c.length;
      if (size > config.maxBodyBytes) {
        tooLarge = true;
        chunks.length = 0;
        res.setHeader('Connection', 'close');
        sendJson(res, 413, { error: 'الطلب كبير جدا' });
        req.destroy();
      } else chunks.push(c);
    });
    req.on('error', () => {});
    req.on('end', () => { if (!tooLarge) onApi(req, res, chunks); });
  };
}

// The address in a redirect comes from the request, so only a plain host is accepted.
const safeHost = (host, port) => (/^[A-Za-z0-9.\-]+(:\d+)?$|^\[[0-9A-Fa-f:.]+\](:\d+)?$/.test(host || '') ? host : `localhost:${port}`);

const SOCKET_IDLE_MS = 120000;
const FIRST_BYTE_MS = 15000;

// A client that sends a request byte by byte would pass every idle timeout and hold
// its connection forever. This deadline covers the whole request, whatever its pace.
const DEADLINE = Symbol('deadline');

function guardDeadline(server, connectionEvent, ms) {
  const arm = (socket) => {
    clearTimeout(socket[DEADLINE]);
    socket[DEADLINE] = setTimeout(() => socket.destroy(), ms);
    socket[DEADLINE].unref();
  };
  server.on(connectionEvent, (socket) => {
    arm(socket);
    socket.once('close', () => clearTimeout(socket[DEADLINE]));
  });
  server.on('request', (req, res) => {
    const { socket } = req;
    arm(socket);
    res.once('close', () => { if (!socket.destroyed) arm(socket); });
  });
}

function limitServer(server, config, connectionEvent = 'connection') {
  guardDeadline(server, connectionEvent, config.requestDeadlineMs);
  server.headersTimeout = 15000;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 10000;
  server.maxHeadersCount = 64;
  server.setTimeout(SOCKET_IDLE_MS, (socket) => socket.destroy());
  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  });
  return server;
}

// What would make devices refuse the certificate on the day.
function certificateWarnings(pem, ips, now = Date.now()) {
  let cert;
  try {
    cert = new crypto.X509Certificate(pem);
  } catch {
    return ['The HTTPS certificate cannot be read. Run ./make-cert.sh'];
  }
  const out = [];
  const daysLeft = Math.floor((new Date(cert.validTo).getTime() - now) / 86400000);
  if (daysLeft < 0) out.push('The HTTPS certificate has expired. Run ./make-cert.sh');
  else if (daysLeft < 14) out.push(`The HTTPS certificate expires in ${daysLeft} days. Run ./make-cert.sh`);
  const missing = ips.filter((ip) => !cert.checkIP(ip));
  if (missing.length) out.push(`The HTTPS certificate does not cover ${missing.join(', ')}: other devices will see an error. Run ./make-cert.sh`);
  return out;
}

function createListener(onRequest, config) {
  const certFile = path.join(config.certDir, 'cert.pem');
  const keyFile = path.join(config.certDir, 'key.pem');
  const secure = fs.existsSync(certFile) && fs.existsSync(keyFile);
  let server;
  if (secure) {
    const tls = limitServer(https.createServer({
      cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile), minVersion: 'TLSv1.2', handshakeTimeout: 10000,
    }, onRequest), config, 'secureConnection');
    tls.on('tlsClientError', () => {});
    // Same port for both: someone who types http:// is sent to https://.
    const redirect = limitServer(http.createServer((req, res) => {
      res.writeHead(307, { Location: `https://${safeHost(req.headers.host, config.port)}${req.url}` }).end();
    }), config);
    server = net.createServer((socket) => {
      socket.on('error', () => {});
      // A connection that never says anything does not hold a place for long.
      socket.setTimeout(FIRST_BYTE_MS, () => socket.destroy());
      socket.once('data', (first) => {
        socket.setTimeout(SOCKET_IDLE_MS);
        socket.pause();
        socket.unshift(first);
        (first[0] === 22 ? tls : redirect).emit('connection', socket); // 22 = TLS handshake
        process.nextTick(() => socket.resume());
      });
    });
  } else {
    server = limitServer(http.createServer(onRequest), config);
  }
  server.maxConnections = 512;
  return { server, secure, scheme: secure ? 'https' : 'http', certPem: secure ? fs.readFileSync(certFile) : null };
}

module.exports = { createHandler, createListener, certificateWarnings, isLoopback, safeHost, SECURITY_HEADERS };
