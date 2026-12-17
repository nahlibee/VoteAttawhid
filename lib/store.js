'use strict';
// Saved data: atomic and durable writes, all-or-nothing changes, backups, upgrades.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const audit = require('./audit');
const { HASHED_KEY, sessionKey, newTeamCode } = require('./auth');

const SCHEMA_VERSION = 2;

const emptyDb = () => ({
  version: SCHEMA_VERSION,
  settings: { expected: 170, present: 0, supHash: '', supSalt: '' },
  people: [], // {id, name, isMember}
  rounds: [], // {id, title, kind, mode, candidates, min, max, seats, threshold, status, published, void}
  ballots: [], // {id, roundId, team, choices, at}
  sessions: {}, // sha256(token) -> {role, team, at}
  teams: [], // {id, name, code}: created by the supervisor
  log: [], // {at, who, text, h}: hash-chained history, never edited
  paperKeys: {}, // "team:clientId" -> ballot id, so a retried save is not counted twice
  seq: { p: 0, r: 0, b: 0, t: 0 },
});

// Brings data saved by any earlier version up to date. Each step looks at the data
// itself and does nothing when already applied, so running it again is harmless.
function migrate(db) {
  const counts = { expected: db.settings.expected, present: db.settings.present };
  // Rounds closed before counts were frozen keep the counts in force now.
  for (const r of db.rounds) if (r.status === 'closed' && !r.frozen) r.frozen = { ...counts };

  // Data from the version with one shared team code: each team gets its own code,
  // and the old team logins stop working.
  if ('teamCode' in db.settings) {
    delete db.settings.teamCode;
    const names = new Set([...db.teams.map((t) => t.name), ...db.ballots.map((b) => b.team)]);
    names.delete('المشرف');
    db.teams = [];
    db.seq.t = 0;
    for (const name of names) db.teams.push({ id: ++db.seq.t, name, code: newTeamCode(db.teams) });
    for (const [token, s] of Object.entries(db.sessions)) if (s.role !== 'supervisor') delete db.sessions[token];
  }

  // Login tokens are saved as fingerprints only.
  const now = Date.now();
  const sessions = {};
  for (const [key, s] of Object.entries(db.sessions)) {
    sessions[HASHED_KEY.test(key) ? key : sessionKey(key)] = { ...s, at: s.at || now };
  }
  db.sessions = sessions;

  // One device per team: if saved data has several logins for a team, the latest stays.
  const latest = new Map();
  for (const [key, s] of Object.entries(db.sessions)) {
    if (s.role !== 'team') continue;
    if (latest.has(s.team)) delete db.sessions[latest.get(s.team)];
    latest.set(s.team, key);
  }

  audit.chainLegacy(db.log);
  for (const r of db.rounds) if (r.status === 'closed' && !r.seal) r.seal = audit.sealOf(db.ballots, r.id);
  db.paperKeys = db.paperKeys || {};
  db.version = SCHEMA_VERSION;
}

function assertShape(data, file) {
  const ok = data && typeof data === 'object' && !Array.isArray(data)
    && data.settings && typeof data.settings === 'object'
    && ['people', 'rounds', 'ballots', 'teams', 'log'].every((k) => data[k] === undefined || Array.isArray(data[k]));
  if (!ok) throw new Error(`The data file does not have the expected structure: ${file}`);
}

// On Windows an antivirus or the search indexer can hold the file for a moment and
// make the swap fail; waiting a little and trying again lets the save go through.
function renameRetrying(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      return fs.renameSync(from, to);
    } catch (e) {
      if (process.platform !== 'win32' || attempt > 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * attempt);
    }
  }
}

// Written to a temporary file, flushed to disk, then swapped in: a power cut
// leaves either the previous version or the new one, never half a file.
function writeDurable(file, text) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.fchmodSync(fd, 0o600); // also when a leftover temporary file had other rights
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  renameRetrying(tmp, file);
  let dir;
  try {
    dir = fs.openSync(path.dirname(file), 'r');
    fs.fsyncSync(dir);
  } catch { /* some file systems cannot flush a folder */ } finally {
    if (dir !== undefined) fs.closeSync(dir);
  }
}

class Store {
  constructor(dir, { mirrorDir = '' } = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'vote.json');
    this.db = emptyDb();
    this.persisted = null;
    this.inTransaction = false;
    this.mirrorDir = mirrorDir;
    this.mirrorFile = mirrorDir ? path.join(mirrorDir, 'vote.mirror.json') : '';
    this.mirror = { enabled: !!mirrorDir, ok: null, at: null };
    this.mirrorDirty = false;
    this.mirroring = false;
  }

  load() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.restrictAccess();
    if (fs.existsSync(this.file)) {
      const text = fs.readFileSync(this.file, 'utf8');
      let data;
      try {
        data = JSON.parse(text);
      } catch (e) {
        // Never start on a damaged file: a save would replace what can still be recovered.
        throw new Error(`The data file is damaged and was left untouched: ${this.file} (${e.message}). Restore the latest vote.backup-*.json.`);
      }
      assertShape(data, this.file);
      this.backup(text);
      const base = emptyDb();
      Object.assign(this.db, data);
      this.db.settings = { ...base.settings, ...data.settings };
      this.db.seq = { ...base.seq, ...data.seq };
      for (const key of ['people', 'rounds', 'ballots', 'teams', 'log']) this.db[key] = data[key] || [];
      this.db.sessions = data.sessions || {};
      migrate(this.db);
      this.persisted = text;
      this.commit();
    } else {
      this.persisted = JSON.stringify(this.db);
    }
    this.keepPreviousMirror();
    this.scheduleMirror();
    return this;
  }

  // A key used for an earlier run keeps that copy under another name.
  keepPreviousMirror() {
    if (!this.mirrorFile) return;
    try {
      if (fs.readFileSync(this.mirrorFile, 'utf8') !== this.persisted) {
        fs.renameSync(this.mirrorFile, path.join(this.mirrorDir, `vote.mirror-${Date.now()}.json`));
      }
    } catch { /* no earlier copy, or the key is not there yet */ }
  }

  // Runs beside the count: a slow or missing key never delays or refuses a paper.
  // The folder is not created, so an unplugged key cannot pass for a working one.
  scheduleMirror() {
    if (!this.mirrorFile) return;
    this.mirrorDirty = true;
    if (this.mirroring) return;
    this.mirroring = true;
    (async () => {
      while (this.mirrorDirty) {
        this.mirrorDirty = false;
        const text = this.persisted;
        const tmp = `${this.mirrorFile}.tmp`;
        try {
          const handle = await fsp.open(tmp, 'w', 0o600);
          try {
            await handle.writeFile(text);
            await handle.sync();
          } finally {
            await handle.close();
          }
          await fsp.rename(tmp, this.mirrorFile);
          this.mirror = { enabled: true, ok: true, at: Date.now() };
        } catch (e) {
          if (this.mirror.ok !== false) console.error(`Second copy failed (${this.mirrorDir}): ${e.message}`);
          this.mirror = { enabled: true, ok: false, at: this.mirror.at };
          setTimeout(() => this.scheduleMirror(), 5000).unref();
        }
      }
      this.mirroring = false;
    })();
  }

  restrictAccess() {
    try {
      fs.chmodSync(this.dir, 0o700);
      for (const f of fs.readdirSync(this.dir)) {
        if (/^vote.*\.json$/.test(f)) fs.chmodSync(path.join(this.dir, f), 0o600);
      }
    } catch { /* a mounted volume may not allow it */ }
  }

  // One copy per distinct content: restarting without changes adds no file.
  backup(text, label = 'backup') {
    const newest = fs.readdirSync(this.dir)
      .filter((f) => /^vote\.backup-\d+\.json$/.test(f))
      .sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]))[0];
    if (label === 'backup' && newest && fs.readFileSync(path.join(this.dir, newest), 'utf8') === text) return null;
    for (let stamp = Date.now(); ; stamp++) {
      const target = path.join(this.dir, `vote.${label}-${stamp}.json`);
      try {
        fs.writeFileSync(target, text, { mode: 0o600, flag: 'wx' });
        return target;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
    }
  }

  // Called when the app stops, so the last change also reaches the second copy.
  flushMirror() {
    if (!this.mirrorFile) return;
    try {
      writeDurable(this.mirrorFile, this.persisted);
    } catch { /* the key is gone: the main file is safe */ }
  }

  // Runs a change: either all of it is saved, or none of it happened.
  transaction(fn) {
    if (this.inTransaction) return fn();
    this.inTransaction = true;
    try {
      const out = fn();
      if (out && typeof out.then === 'function') throw new Error('A transaction must be synchronous');
      this.commit();
      return out;
    } catch (e) {
      this.rollback();
      throw e;
    } finally {
      this.inTransaction = false;
    }
  }

  commit() {
    const text = JSON.stringify(this.db);
    if (text === this.persisted) return;
    writeDurable(this.file, text);
    this.persisted = text;
    this.scheduleMirror();
  }

  rollback() {
    const saved = JSON.parse(this.persisted);
    for (const key of Object.keys(this.db)) delete this.db[key];
    Object.assign(this.db, saved);
  }
}

module.exports = { Store, migrate, emptyDb, SCHEMA_VERSION };
