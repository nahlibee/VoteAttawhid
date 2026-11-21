'use strict';
// The election's rules applied to the saved data. Nothing here knows about HTTP.
const { computeResults, majority, norm, shortPaper, cleanName } = require('./results');
const { bad } = require('./errors');
const audit = require('./audit');
const { newTeamCode, isLive, endSessions } = require('./auth');

const KINDS = new Set(['nomination', 'president', 'runoff', 'bureau', 'bureau2', 'custom']);
const MAX_PENDING_NAMES = 200;
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;

const list = (v) => (Array.isArray(v) ? v : []);
const person = (db, id) => db.people.find((p) => p.id === id);
const findRound = (db, id) => db.rounds.find((r) => r.id === id) || bad('الجولة غير موجودة', 404);
const findBallot = (db, id) => db.ballots.find((x) => x.id === id) || bad('الورقة غير موجودة', 404);

// A whole number, given as a number or as digits; never true, [], or an empty text.
function toInt(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^\s*-?\d+\s*$/.test(v)) return Number(v);
  return NaN;
}

function intIn(v, lo, hi, label) {
  const n = toInt(v);
  if (!Number.isInteger(n) || n < lo || n > hi) bad(`قيمة غير صالحة: ${label}`);
  return n;
}

// ---------- people ----------
// addedBy: the team that wrote this unknown name. Such a name waits for the
// supervisor's decision (pending) and its votes are not counted until accepted.
function addPerson(db, rawName, isMember, addedBy) {
  const name = cleanName(rawName);
  if (!name) bad('الاسم فارغ');
  if (name.length > 80) bad('الاسم طويل جدا');
  const key = norm(name);
  let p = db.people.find((x) => norm(x.name) === key);
  if (p) {
    // A supervisor adding an existing non-member as a member promotes them.
    if (isMember && !p.isMember) p.isMember = true;
    if (isMember) delete p.pending;
    return p;
  }
  if (addedBy && db.people.filter((x) => x.pending).length >= MAX_PENDING_NAMES) {
    bad('أسماء كثيرة في انتظار قرار المشرف. اطلب منه البت فيها أولا.', 429);
  }
  p = { id: ++db.seq.p, name, isMember: !!isMember };
  if (!isMember && addedBy) Object.assign(p, { pending: true, addedBy, addedAt: Date.now() });
  db.people.push(p);
  return p;
}

function personUsed(db, id) {
  return db.ballots.some((b) => b.choices.includes(id) || (b.dropped || []).includes(id))
    || db.rounds.some((r) => r.candidates.includes(id));
}

// Splits the names written on a paper into those written once (counted) and
// those written more than once (not counted at all).
function splitDuplicates(ids) {
  const times = new Map();
  for (const id of ids) times.set(id, (times.get(id) || 0) + 1);
  const kept = [...times.keys()].filter((id) => times.get(id) === 1);
  const dropped = [...times.keys()].filter((id) => times.get(id) > 1);
  return { kept, dropped };
}

function mergePeople(db, from, to) {
  const swap = (ids) => ids.map((c) => (c === from.id ? to.id : c));
  const intact = new Set(db.rounds.filter((r) => r.status === 'closed' && r.seal === audit.sealOf(db.ballots, r.id)).map((r) => r.id));
  for (const r of db.rounds) r.candidates = [...new Set(swap(r.candidates))];
  // A paper that had both spellings now has the same name twice: the duplicate
  // rule applies, and a paper left under the minimum becomes a cancelled paper.
  const cancelled = {};
  for (const b of db.ballots) {
    if (b.cancelled) continue;
    // A name already removed as a duplicate stays removed, even if its other
    // spelling was written once: that person is now on the paper three times.
    const wasDropped = swap(b.dropped || []);
    const { kept, dropped } = splitDuplicates(swap(b.choices));
    b.dropped = [...new Set([...wasDropped, ...dropped])];
    b.choices = kept.filter((c) => !b.dropped.includes(c));
    if (!b.dropped.length) delete b.dropped;
    const r = db.rounds.find((x) => x.id === b.roundId);
    if (r && b.choices.length < r.min) {
      cancelled[r.title] = (cancelled[r.title] || 0) + 1;
      Object.assign(b, { choices: [], cancelled: true, cancelledByMerge: true });
      delete b.dropped;
      delete b.ignored;
    }
  }
  db.people = db.people.filter((p) => p !== from);
  // A merge is a recorded change to closed rounds: their seal follows it,
  // unless the seal was already broken, which must stay visible.
  for (const r of db.rounds) if (intact.has(r.id)) r.seal = audit.sealOf(db.ballots, r.id);
  return cancelled;
}

// ---------- teams ----------
// The supervisor creates the teams: each one gets the next free "الفريق N" and its own code.
function addTeam(db) {
  const used = new Set([...db.teams.map((t) => t.name), ...db.ballots.map((b) => b.team)]);
  let n = 1;
  while (used.has(`الفريق ${n}`)) n++;
  const team = { id: ++db.seq.t, name: `الفريق ${n}`, code: newTeamCode(db.teams) };
  db.teams.push(team);
  return team;
}

const teamInUse = (db, name, ttlMs) => Object.values(db.sessions)
  .some((s) => s.role === 'team' && s.team === name && isLive(s, ttlMs));

const endTeamSessions = (db, name) => endSessions(db, (s) => s.role === 'team' && s.team === name);

// ---------- results ----------
// The counts a round is judged on. A closed round keeps the counts it was closed
// with, so changing the present count later only affects rounds still in progress.
const countsNow = (db) => ({ expected: db.settings.expected, present: db.settings.present });

const resultsFor = (db, r) => computeResults(r, db.ballots.filter((b) => b.roundId === r.id), db.people, r.frozen || countsNow(db));

// Tells whether a paper is cancelled because a rejected name left it too short.
function shortChecker(db) {
  const byId = new Map(db.people.map((p) => [p.id, p]));
  const rounds = new Map(db.rounds.map((r) => [r.id, r]));
  return (b) => !b.cancelled && shortPaper(rounds.get(b.roundId), b, byId);
}

// Who holds a seat in each closed round, to notice a later change that alters it.
function closedOutcomes(db) {
  const out = new Map();
  for (const r of db.rounds) {
    if (r.status !== 'closed') continue;
    const rows = resultsFor(db, r).rows.filter((x) => x.status === 'elected' || x.status === 'tied');
    out.set(r.id, JSON.stringify(rows.map((x) => [x.id, x.status]).sort((a, b) => a[0] - b[0])));
  }
  return out;
}

function changedOutcomes(db, before) {
  const after = closedOutcomes(db);
  return db.rounds.filter((r) => before.has(r.id) && after.has(r.id) && before.get(r.id) !== after.get(r.id));
}

// A paper as written in the history.
function paperText(db, b) {
  const r = db.rounds.find((x) => x.id === b.roundId);
  const names = b.cancelled ? 'ورقة ملغاة' : b.choices.map((id) => person(db, id)?.name || '؟').join(' ، ');
  return `#${b.id} (${b.team}، ${r ? r.title : '؟'}): ${names}`;
}

// ---------- rounds ----------
// The president vote is between the names retained by the latest nomination round
// (including any tied for the last place); the run-off is between candidates of the
// latest president vote. Returns null when there is no such earlier round.
function allowedCandidates(db, kind, exceptId) {
  const source = { president: 'nomination', runoff: 'president' }[kind];
  if (!source) return null;
  const prev = db.rounds.filter((r) => r.kind === source && r.id !== exceptId).sort((a, b) => b.id - a.id)[0];
  if (!prev) return null;
  const ids = kind === 'president'
    ? resultsFor(db, prev).rows.filter((x) => x.status === 'elected' || x.status === 'tied').map((x) => x.id)
    : prev.candidates;
  return { ids, title: prev.title };
}

function roundInput(db, body, existing) {
  const mode = body.mode === 'open' ? 'open' : 'list';
  const kind = KINDS.has(body.kind) ? body.kind : 'custom';
  const candidates = mode === 'list' ? [...new Set(list(body.candidates).map(toInt))] : [];
  if (candidates.some((id) => !person(db, id))) bad('مرشح غير موجود في اللائحة');
  // A bureau re-vote can be on a single remaining candidate, who must still reach the majority.
  if (mode === 'list' && kind === 'bureau2' && !candidates.length) bad('يجب اختيار مرشح واحد على الأقل');
  if (mode === 'list' && kind !== 'bureau2' && candidates.length < 2) bad('يجب اختيار مرشحين اثنين على الأقل');
  const allowed = mode === 'list' ? allowedCandidates(db, kind, existing && existing.id) : null;
  if (allowed && candidates.some((id) => !allowed.ids.includes(id))) {
    bad(`المرشحون في هذه الجولة يجب أن يكونوا من المحتفظ بهم في «${allowed.title}»`);
  }
  const min = intIn(body.min, 1, 20, 'الحد الأدنى');
  const max = intIn(body.max, min, 20, 'الحد الأقصى');
  if (mode === 'list' && max > candidates.length) bad('الحد الأقصى أكبر من عدد المرشحين');
  const title = cleanName(body.title).slice(0, 120) || bad('عنوان الجولة فارغ');
  return Object.assign(existing || {}, {
    title, mode, candidates, min, max, kind,
    seats: intIn(body.seats, 1, 20, 'عدد المقاعد'),
    threshold: ['none', 'absolute', 'present'].includes(body.threshold) ? body.threshold : 'none',
  });
}

function createRound(db, body) {
  const r = roundInput(db, body);
  Object.assign(r, { id: ++db.seq.r, status: 'draft', published: false, void: 0 });
  db.rounds.push(r);
  return r;
}

function changeRound(db, r, body, log) {
  const changes = [];
  if (body.status !== undefined) {
    if (!['draft', 'open', 'closed'].includes(body.status)) bad('حالة غير صالحة');
    if (body.status === 'draft' && r.status !== 'draft' && db.ballots.some((b) => b.roundId === r.id)) {
      bad('لا يمكن إرجاع جولة فيها أوراق إلى «لم تفتح بعد»');
    }
    // One round at a time, so a team cannot enter a paper in the wrong round.
    if (body.status === 'open' && r.status !== 'open') {
      const other = db.rounds.find((x) => x !== r && x.status === 'open');
      if (other) bad(`أغلق أولا الجولة المفتوحة: «${other.title}»`);
      const allowed = r.mode === 'list' ? allowedCandidates(db, r.kind, r.id) : null;
      if (allowed && r.candidates.some((id) => !allowed.ids.includes(id))) {
        bad(`تغيرت نتيجة «${allowed.title}»: بعض مرشحي هذه الجولة لم يعودوا من المحتفظ بهم. عدل لائحة المرشحين أولا.`);
      }
    }
    const wasStatus = r.status;
    if (body.status === 'closed' && r.status !== 'closed') {
      r.frozen = countsNow(db);
      r.seal = audit.sealOf(db.ballots, r.id);
    }
    if (body.status !== 'closed') { delete r.frozen; delete r.seal; }
    r.status = body.status;
    if (r.status !== wasStatus) {
      if (r.status === 'open') {
        changes.push(`${wasStatus === 'closed' ? 'إعادة فتح' : 'فتح'} الجولة: ${r.title}`);
        // The public screen must never follow a count that is in progress.
        if (r.published) {
          r.published = false;
          changes.push(`إخفاء نتيجة الجولة بسبب إعادة فتحها: ${r.title}`);
        }
      } else if (r.status === 'closed') {
        const res = resultsFor(db, r);
        changes.push(`إغلاق الجولة: ${r.title} (${res.valid} صحيحة، ${res.void} ملغاة) · بصمة الأوراق: ${r.seal.slice(0, 12)}`);
      } else changes.push(`إرجاع الجولة إلى «لم تفتح بعد»: ${r.title}`);
    }
  }
  if (body.published !== undefined && r.published !== !!body.published) {
    if (body.published && r.status !== 'closed') bad('لا يمكن نشر النتيجة قبل إغلاق الجولة');
    r.published = !!body.published;
    changes.push(`${r.published ? 'نشر' : 'إخفاء'} نتيجة الجولة: ${r.title}`);
  }
  if (body.void !== undefined) {
    const was = r.void || 0;
    r.void = intIn(body.void, 0, 100000, 'الأوراق الملغاة');
    if (r.void !== was) changes.push(`الأوراق الملغاة في «${r.title}»: ${was} ← ${r.void}`);
  }
  if (body.config) {
    if (db.ballots.some((b) => b.roundId === r.id)) bad('لا يمكن تعديل جولة تم إدخال أوراقها');
    roundInput(db, body.config, r);
    changes.push(`تعديل الجولة: ${r.title}`);
  }
  changes.forEach(log);
  return r;
}

// ---------- papers ----------
function addBallot(db, session, body) {
  const clientId = body.clientId === undefined ? null : String(body.clientId);
  if (clientId !== null && !CLIENT_ID.test(clientId)) bad('معرف الورقة غير صالح');
  const paperKey = clientId && `${session.team}:${clientId}`;
  // The same paper sent again (the answer to the first try was lost) is not a new paper.
  if (paperKey && Object.hasOwn(db.paperKeys, paperKey)) {
    const saved = db.ballots.find((b) => b.id === db.paperKeys[paperKey]);
    if (!saved) bad('سبق حفظ هذه الورقة ثم حذفها المشرف. لإدخالها من جديد اضغط «حفظ الورقة» مرة أخرى.', 409);
    if (saved.roundId !== toInt(body.roundId)) bad('معرف الورقة مستعمل في جولة أخرى', 409);
    return { ...saved, replayed: true };
  }

  const r = findRound(db, toInt(body.roundId));
  if (r.status !== 'open') bad('هذه الجولة غير مفتوحة للإدخال');
  // Papers that are not accepted are set aside: only the supervisor counts them.
  if (body.cancelled) bad('الأوراق الملغاة يحسبها المشرف فقط', 403);
  const written = list(body.choices).map(toInt);
  // Names written on the paper that are not candidates of this round: the team
  // counts them (body.ignored) without having to type them.
  let ignored = body.ignored === undefined ? 0 : intIn(body.ignored, 0, 20, 'الأسماء الخارجة عن اللائحة');
  if (written.length + ignored > 20) bad('عدد الأسماء في الورقة كبير جدا');
  for (const c of written) if (!person(db, c)) bad('اسم غير موجود');
  // A name that is not a candidate, or is written more than once, is removed from
  // the paper as if it was never written. The limits are then checked on the rest.
  const outside = r.mode === 'list' ? written.filter((c) => !r.candidates.includes(c)) : [];
  ignored += outside.length;
  const { kept: choices, dropped } = splitDuplicates(written.filter((c) => !outside.includes(c)));
  if (choices.length < r.min || choices.length > r.max) {
    bad((dropped.length || ignored ? `بعد حذف الأسماء المكررة أو الخارجة عن اللائحة يبقى ${choices.length} من الأسماء. ` : '')
      + `عدد الأسماء يجب أن يكون بين ${r.min} و ${r.max}. ضع الورقة جانبا ليفحصها المشرف`);
  }
  if (shortChecker(db)({ roundId: r.id, choices })) {
    bad(`بعد حذف الأسماء المرفوضة يبقى أقل من ${r.min} أسماء. ضع الورقة جانبا ليفحصها المشرف`);
  }
  const b = { id: ++db.seq.b, roundId: r.id, team: session.team, choices, at: Date.now() };
  if (dropped.length) b.dropped = dropped;
  if (ignored) b.ignored = ignored;
  db.ballots.push(b);
  if (paperKey) db.paperKeys[paperKey] = b.id;
  return b;
}

function roundBallots(db, r) {
  const isShort = shortChecker(db);
  return db.ballots.filter((b) => b.roundId === r.id).map((b) => (isShort(b) ? { ...b, short: true } : b));
}

// ---------- what each screen receives ----------
function publicState(db, ready) {
  return {
    ready,
    rounds: db.rounds.filter((r) => r.published).map((r) => {
      const results = resultsFor(db, r);
      // Free-nomination rounds only show who was retained, not every name written.
      if (r.mode === 'open') results.rows = results.rows.filter((x) => x.status === 'elected' || x.status === 'tied');
      return { id: r.id, title: r.title, kind: r.kind, mode: r.mode, seats: r.seats, results };
    }),
  };
}

function teamState(db, session) {
  const open = db.rounds.filter((r) => r.status === 'open');
  const openIds = new Set(open.map((r) => r.id));
  const mine = db.ballots.filter((b) => b.team === session.team && openIds.has(b.roundId));
  const isShort = shortChecker(db);
  const counts = {};
  const cancelled = {};
  for (const b of mine) {
    const into = b.cancelled || isShort(b) ? cancelled : counts;
    into[b.roundId] = (into[b.roundId] || 0) + 1;
  }
  return {
    team: session.team,
    rounds: open.map(({ id, title, mode, candidates, min, max }) => ({ id, title, mode, candidates, min, max })),
    people: db.people,
    counts,
    cancelled,
    recent: mine.slice(-15).reverse().map((b) => (isShort(b) ? { ...b, short: true } : b)),
  };
}

function adminState(db, ttlMs) {
  const isShort = shortChecker(db);
  const used = new Set();
  const papers = new Map();
  const perTeamTotal = new Map();
  const perRound = new Map();
  for (const b of db.ballots) {
    for (const c of b.choices) { used.add(c); papers.set(c, (papers.get(c) || 0) + 1); }
    for (const c of b.dropped || []) used.add(c);
    const off = !!(b.cancelled || isShort(b));
    const total = perTeamTotal.get(b.team) || { all: 0, cancelled: 0 };
    total.all++;
    if (off) total.cancelled++;
    perTeamTotal.set(b.team, total);
    const byTeam = perRound.get(b.roundId) || {};
    const t = byTeam[b.team] || (byTeam[b.team] = { valid: 0, cancelled: 0 });
    t[off ? 'cancelled' : 'valid']++;
    perRound.set(b.roundId, byTeam);
  }
  for (const r of db.rounds) r.candidates.forEach((c) => used.add(c));
  return {
    settings: {
      expected: db.settings.expected, present: db.settings.present,
      absolute: majority(db.settings.expected), presentMajority: majority(db.settings.present),
    },
    people: db.people.map((p) => ({ ...p, used: used.has(p.id), papers: papers.get(p.id) || 0 })),
    teams: db.teams.map((t) => {
      const total = perTeamTotal.get(t.name) || { all: 0, cancelled: 0 };
      return { ...t, ballots: total.all - total.cancelled, cancelled: total.cancelled, inUse: teamInUse(db, t.name, ttlMs) };
    }),
    deleteRequests: db.ballots.filter((b) => b.deleteRequest)
      .map((b) => ({ ...b, roundTitle: db.rounds.find((r) => r.id === b.roundId)?.title || '؟' })),
    rounds: db.rounds.map((r) => ({ ...r, results: resultsFor(db, r), perTeam: perRound.get(r.id) || {} })),
  };
}

// Checks that the saved history and the papers of closed rounds were not altered.
function auditReport(db) {
  return {
    history: audit.verify(db.log),
    rounds: db.rounds.filter((r) => r.status === 'closed').map((r) => ({
      id: r.id, title: r.title, ok: r.seal === audit.sealOf(db.ballots, r.id), seal: r.seal || null,
    })),
  };
}

module.exports = {
  person, findRound, findBallot, roundBallots, intIn,
  addPerson, personUsed, mergePeople,
  addTeam, teamInUse, endTeamSessions,
  countsNow, resultsFor, closedOutcomes, changedOutcomes, paperText,
  createRound, changeRound, addBallot,
  publicState, teamState, adminState, auditReport,
};
