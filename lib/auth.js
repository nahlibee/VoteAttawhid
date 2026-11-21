'use strict';
// Codes, login sessions and limits on wrong codes.
const crypto = require('crypto');
const { bad } = require('./errors');
const { sha256 } = require('./audit');

const MIN_SUPERVISOR_CODE = 6;
const MAX_CODE = 128;
const HASHED_KEY = /^[0-9a-f]{64}$/;

// Runs in the thread pool, so a login never freezes the app for the other devices.
const hashCode = (code, salt) => new Promise((resolve, reject) => {
  crypto.scrypt(String(code), salt, 32, (err, key) => (err ? reject(err) : resolve(key.toString('hex'))));
});

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function newCredentials(code) {
  const supSalt = crypto.randomBytes(16).toString('hex');
  return { supSalt, supHash: await hashCode(code, supSalt) };
}

async function checkSupervisorCode(code, settings) {
  const text = String(code ?? '');
  if (!text || text.length > MAX_CODE) return false;
  return safeEqual(await hashCode(text, settings.supSalt), settings.supHash);
}

function validateNewCode(code) {
  const text = String(code ?? '');
  if (text.length < MIN_SUPERVISOR_CODE) bad(`رمز المشرف يجب أن يتكون من ${MIN_SUPERVISOR_CODE} رموز على الأقل`);
  if (text.length > MAX_CODE) bad('رمز المشرف طويل جدا');
  return text;
}

// A random 5-digit code, easy to read out and to type on any keyboard.
function newTeamCode(teams) {
  let code;
  do code = String(crypto.randomInt(1e5)).padStart(5, '0');
  while (teams.some((t) => t.code === code));
  return code;
}

// Arabic digits and spaces are accepted, so the code can be typed as it is shown.
const cleanTeamCode = (code) => String(code ?? '').slice(0, 32)
  .replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 0x660).replace(/\s/g, '');

// Compares against every team, so the time taken does not reveal a match.
function findTeamByCode(teams, code) {
  let found = null;
  for (const t of teams) if (typeof t.code === 'string' && t.code && safeEqual(t.code, code)) found = t;
  return code ? found : null;
}

// ---------- sessions: only a fingerprint of each login token is saved ----------
const sessionKey = (token) => sha256(String(token));

function createSession(db, role, team) {
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[sessionKey(token)] = { role, team, at: Date.now() };
  return token;
}

const isLive = (s, ttlMs, now = Date.now()) => !s.at || now - s.at < ttlMs;

function findSession(db, token, ttlMs) {
  if (typeof token !== 'string' || !token || token.length > 128) return null;
  const key = sessionKey(token);
  if (!Object.hasOwn(db.sessions, key)) return null;
  const s = db.sessions[key];
  return isLive(s, ttlMs) ? s : null;
}

function purgeExpired(db, ttlMs) {
  const now = Date.now();
  for (const [key, s] of Object.entries(db.sessions)) if (!isLive(s, ttlMs, now)) delete db.sessions[key];
}

function endSessions(db, match) {
  for (const [key, s] of Object.entries(db.sessions)) if (match(s, key)) delete db.sessions[key];
}

// ---------- limits on wrong codes ----------
const WAIT_MESSAGE = 'محاولات خاطئة كثيرة. انتظر دقيقة ثم أعد المحاولة.';

class Throttle {
  constructor(maxTries, blockMs) {
    this.maxTries = maxTries;
    this.blockMs = blockMs;
    this.tries = new Map(); // key -> {fails, until}
  }

  check(key) {
    const t = this.tries.get(key);
    if (!t || !t.until) return;
    if (t.until <= Date.now()) this.tries.delete(key);
    else bad(WAIT_MESSAGE, 429);
  }

  // Returns true when this failure starts a block.
  fail(key) {
    this.prune();
    const t = this.tries.get(key) || { fails: 0, until: 0 };
    t.fails++;
    this.tries.set(key, t);
    if (t.fails < this.maxTries || t.until) return false;
    t.until = Date.now() + this.blockMs;
    return true;
  }

  clear(key) { this.tries.delete(key); }

  prune() {
    if (this.tries.size < 1000) return;
    const now = Date.now();
    for (const [key, t] of this.tries) if (!t.until || t.until <= now) this.tries.delete(key);
  }
}

// Wrong team codes across all devices in the last minute.
class GlobalLimit {
  constructor(max, windowMs = 60000) {
    this.max = max;
    this.windowMs = windowMs;
    this.times = [];
  }

  trim() {
    const from = Date.now() - this.windowMs;
    while (this.times.length && this.times[0] <= from) this.times.shift();
  }

  check() {
    this.trim();
    if (this.times.length >= this.max) bad(WAIT_MESSAGE, 429);
  }

  // Returns true when this failure reaches the limit.
  fail() {
    this.trim();
    this.times.push(Date.now());
    return this.times.length === this.max;
  }
}

module.exports = {
  HASHED_KEY, MIN_SUPERVISOR_CODE,
  hashCode, newCredentials, checkSupervisorCode, validateNewCode,
  newTeamCode, cleanTeamCode, findTeamByCode,
  sessionKey, createSession, findSession, purgeExpired, endSessions, isLive,
  Throttle, GlobalLimit,
};
