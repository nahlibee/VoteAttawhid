'use strict';
// The history is a hash chain: each line's fingerprint covers the line before it,
// so editing, removing or reordering a saved line is detected. Each closed round
// also carries a seal of its papers, recorded in that chain.
const crypto = require('crypto');

const GENESIS = '0'.repeat(64);
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const lineHash = (prev, e) => sha256(`${prev}\n${JSON.stringify([e.at, e.who, e.text])}`);

function append(log, who, text) {
  const prev = log.length ? log[log.length - 1].h || GENESIS : GENESIS;
  const entry = { at: Date.now(), who, text };
  entry.h = lineHash(prev, entry);
  log.push(entry);
  return entry;
}

// History saved by a version without fingerprints gets its chain once. A history
// where only some lines have one is left alone, so verify() reports it.
function chainLegacy(log) {
  if (!log.length || log.some((e) => e.h)) return false;
  let prev = GENESIS;
  for (const e of log) { e.h = lineHash(prev, e); prev = e.h; }
  return true;
}

function verify(log) {
  let prev = GENESIS;
  for (let i = 0; i < log.length; i++) {
    if (log[i].h !== lineHash(prev, log[i])) return { ok: false, entries: log.length, brokenAt: i, head: null };
    prev = log[i].h;
  }
  return { ok: true, entries: log.length, brokenAt: null, head: prev };
}

// Fingerprint of everything in a round's papers that decides the count.
function sealOf(ballots, roundId) {
  const rows = ballots.filter((b) => b.roundId === roundId)
    .map((b) => [b.id, b.team, b.choices, b.dropped || [], b.ignored || 0, !!b.cancelled])
    .sort((a, b) => a[0] - b[0]);
  return sha256(JSON.stringify(rows));
}

module.exports = { append, chainLegacy, verify, sealOf, sha256, GENESIS };
