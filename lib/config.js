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
    publicDir: path.join(root, 'public'),
    // Wrong codes allowed per device before it has to wait.
    maxTries,
    blockMs: positive(env.LOGIN_BLOCK_MS, 60000),
    // Wrong team codes allowed per minute across all devices, so that changing
    // network address does not give an attacker more guesses.
    globalMaxTries: positive(env.LOGIN_GLOBAL_MAX, Math.max(30, maxTries * 6)),
    sessionTtlMs: positive(env.SESSION_TTL_HOURS, 24) * 3600000,
    maxBodyBytes: 1e6,
  };
}

module.exports = { loadConfig };
