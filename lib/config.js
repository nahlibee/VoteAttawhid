'use strict';
// Every setting the app reads from the environment, in one place.
const path = require('path');

const positive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

function loadConfig(env = process.env) {
  const root = path.join(__dirname, '..');
  const maxTries = positive(env.LOGIN_MAX_TRIES, 5);
  return {
    port: env.PORT || 3000,
    dataDir: env.DATA_DIR || path.join(root, 'data'),
    certDir: env.CERT_DIR || path.join(root, 'certs'),
    // A second folder, ideally on a USB key, kept up to date after every change.
    mirrorDir: env.BACKUP_DIR || '',
    publicDir: path.join(root, 'public'),
    // Wrong codes allowed per device before it has to wait.
    maxTries,
    blockMs: positive(env.LOGIN_BLOCK_MS, 60000),
    // Wrong team codes allowed per minute across all devices, so that changing
    // network address does not give an attacker more guesses.
    globalMaxTries: positive(env.LOGIN_GLOBAL_MAX, Math.max(30, maxTries * 6)),
    sessionTtlMs: positive(env.SESSION_TTL_HOURS, 24) * 3600000,
    maxBodyBytes: 1e6,
    // Time allowed for one whole request, however slowly it trickles in.
    requestDeadlineMs: positive(env.REQUEST_DEADLINE_MS, 20000),
    // Online only, behind a reverse proxy: the public address of the app, and whether
    // the proxy's X-Forwarded-For header can be trusted for the wrong-code limits.
    allowedOrigins: String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
    trustProxy: env.TRUST_PROXY === '1',
  };
}

module.exports = { loadConfig };
