'use strict';
// Vote counting server. No dependencies: run with `node server.js`.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { computeResults, majority, norm, shortPaper } = require('./lib/results');

// After this many wrong team codes, a device waits before it can try again.
const MAX_CODE_TRIES = Number(process.env.LOGIN_MAX_TRIES) || 5;
const CODE_BLOCK_MS = Number(process.env.LOGIN_BLOCK_MS) || 60000;

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'vote.json');
const PUBLIC = path.join(__dirname, 'public');

let db = {
  settings: { expected: 170, present: 0, supHash: '', supSalt: '' },
  people: [], // {id, name, isMember, noVote}: noVote = registered, but cannot be voted for
  rounds: [], // {id, title, kind, mode, candidates, min, max, seats, threshold, status, published, void, archived}
  ballots: [], // {id, roundId, team, choices, at}
  sessions: {}, // token -> {role, team}
  teams: [], // {id, name, code}: created by the supervisor
  log: [], // {at, who, text, election}: history of changes, never edited
  seq: { p: 0, r: 0, b: 0, t: 0 },
  // The branch election (انتخاب مكتب الفرع) has its own members, teams, counts and
  // rounds. The regional election (انتخاب المكتب الجهوي) keeps its data at the top
  // level, as before, so older data files load unchanged.
  branch: emptyElection(0),
};

function emptyElection(expected) {
  return { settings: { expected, present: 0 }, people: [], rounds: [], ballots: [], teams: [], seq: { p: 0, r: 0, b: 0, t: 0 } };
}

const ELECTIONS = { regional: 'انتخاب المكتب الجهوي', branch: 'انتخاب مكتب الفرع' };
const electionKey = (v) => (v === 'branch' ? 'branch' : 'regional');
const store = (key) => (key === 'branch' ? db.branch : db);
// The election the current request works on. Requests are handled one at a time
// (handle() is synchronous), so a single variable is enough.
let E = db;
let EK = 'regional';
const use = (key) => { EK = electionKey(key); E = store(EK); };

fs.mkdirSync(DATA_DIR, { recursive: true });
if (fs.existsSync(FILE)) {
  const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  // History written before the branch election existed belongs to the regional one.
  if (!saved.branch) for (const e of saved.log || []) e.election = 'regional';
  db = Object.assign(db, saved);
  E = db;
  fs.copyFileSync(FILE, path.join(DATA_DIR, `vote.backup-${Date.now()}.json`));
  // Rounds closed before counts were frozen keep the counts in force now.
  for (const r of db.rounds) if (r.status === 'closed' && !r.frozen) r.frozen = countsNow();
  // Data from the version with one shared team code: each team gets its own code,
  // and the old team logins stop working.
  if ('teamCode' in db.settings) {
    delete db.settings.teamCode;
    const names = new Set([...db.teams.map((t) => t.name), ...db.ballots.map((b) => b.team)]);
    names.delete('المشرف');
    db.teams = [];
    db.seq.t = 0;
    for (const name of names) db.teams.push({ id: ++db.seq.t, name, code: newCode() });
    for (const [token, s] of Object.entries(db.sessions)) if (s.role !== 'supervisor') delete db.sessions[token];
    save();
  }
  // One device per team: if saved data has several logins for a team, the latest stays.
  const latest = new Map();
  for (const [token, s] of Object.entries(db.sessions)) {
    if (s.role !== 'team') continue;
    const k = electionKey(s.election) + '/' + s.team;
    if (latest.has(k)) delete db.sessions[latest.get(k)];
    latest.set(k, token);
  }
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

function save() {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  renameRetrying(tmp, FILE);
}

const hash = (code, salt) => crypto.scryptSync(String(code), salt, 32).toString('hex');
const isSetup = () => !!db.settings.supHash;
// election: the election the change belongs to; none for app-wide events (supervisor logins).
const record = (who, text, election) => db.log.push({ at: Date.now(), who, text, ...(election ? { election } : {}) });

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg, status = 400) => { throw new HttpError(status, msg); };

const list = (v) => (Array.isArray(v) ? v : []);
// One name per line; a column copied from Excel works.
const pastedNames = (text) => {
  const names = String(text || '').split(/[\r\n]+/).map((s) => s.split('\t')[0].trim()).filter(Boolean);
  if (names.length > 5000) bad('اللائحة طويلة جدا');
  return names;
};
const person = (id) => E.people.find((p) => p.id === id);
const round = (id) => E.rounds.find((r) => r.id === id) || bad('الجولة غير موجودة', 404);
const intIn = (v, lo, hi, label) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) bad(`قيمة غير صالحة: ${label}`);
  return n;
};

// addedBy: the team that wrote this unknown name. Such a name waits for the
// supervisor's decision (pending) and its votes are not counted until accepted.
function addPerson(name, isMember, addedBy) {
  name = String(name || '').replace(/\s+/g, ' ').trim();
  if (!name) bad('الاسم فارغ');
  if (name.length > 80) bad('الاسم طويل جدا');
  const key = norm(name);
  let p = E.people.find((x) => norm(x.name) === key);
  if (p) {
    // A supervisor adding an existing non-member as a member promotes them.
    if (isMember && !p.isMember) p.isMember = true;
    if (isMember) delete p.pending;
    return p;
  }
  p = { id: ++E.seq.p, name, isMember: !!isMember };
  if (!isMember && addedBy) Object.assign(p, { pending: true, addedBy, addedAt: Date.now() });
  E.people.push(p);
  return p;
}

// A random 5-digit code, easy to read out and to type on any keyboard.
function newCode() {
  let code;
  do code = String(crypto.randomInt(1e5)).padStart(5, '0');
  // Unique across both elections: the code alone tells which election a team counts.
  while ([...db.teams, ...db.branch.teams].some((t) => t.code === code));
  return code;
}

// The supervisor creates the teams: each one gets the next free "الفريق N" and its own code.
function addTeam() {
  const used = new Set([...E.teams.map((t) => t.name), ...E.ballots.map((b) => b.team)]);
  let n = 1;
  while (used.has(`الفريق ${n}`)) n++;
  const team = { id: ++E.seq.t, name: `الفريق ${n}`, code: newCode() };
  E.teams.push(team);
  return team;
}

// Wrong team codes per device address: {fails, until}.
const codeTries = new Map();

function checkCodeBlock(ip) {
  const t = codeTries.get(ip);
  if (!t || !t.until) return;
  if (t.until <= Date.now()) codeTries.delete(ip);
  else bad('محاولات خاطئة كثيرة. انتظر دقيقة ثم أعد المحاولة.', 429);
}

function wrongCode(ip) {
  const t = codeTries.get(ip) || { fails: 0, until: 0 };
  t.fails++;
  codeTries.set(ip, t);
  if (t.fails >= MAX_CODE_TRIES) {
    t.until = Date.now() + CODE_BLOCK_MS;
    record('النظام', `حظر مؤقت للجهاز ${ip} بعد ${t.fails} رموز خاطئة`);
    save();
  }
  bad('الرمز غير صحيح', 401);
}

// Team names repeat between elections («الفريق 1» in each), so the election is compared too.
const isTeamSession = (s, name) => s.role === 'team' && s.team === name && electionKey(s.election) === EK;

function teamInUse(name) {
  return Object.values(db.sessions).some((s) => isTeamSession(s, name));
}

function endTeamSessions(name) {
  for (const [token, s] of Object.entries(db.sessions)) if (isTeamSession(s, name)) delete db.sessions[token];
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

// The counts a round is judged on. A closed round keeps the counts it was closed
// with, so changing the present count later only affects rounds still in progress.
function countsNow() {
  return { expected: E.settings.expected, present: E.settings.present };
}

function resultsFor(r) {
  // An archived round shows the results saved when it was archived.
  if (r.archived) return r.archived.results;
  return computeResults(r, E.ballots.filter((b) => b.roundId === r.id), E.people, r.frozen || countsNow());
}

const archivedIds = () => new Set(E.rounds.filter((r) => r.archived).map((r) => r.id));

// activeOnly: ignore archived rounds.
function personUsed(id, activeOnly = false) {
  const skip = activeOnly ? archivedIds() : new Set();
  return E.ballots.some((b) => !skip.has(b.roundId) && (b.choices.includes(id) || (b.dropped || []).includes(id)))
    || E.rounds.some((r) => !skip.has(r.id) && r.candidates.includes(id));
}

// Tells whether a paper is cancelled because a rejected name left it too short.
function shortChecker() {
  const byId = new Map(E.people.map((p) => [p.id, p]));
  const rounds = new Map(E.rounds.map((r) => [r.id, r]));
  return (b) => !b.cancelled && shortPaper(rounds.get(b.roundId), b, byId);
}

// A paper as written in the history.
function paperText(b) {
  const r = E.rounds.find((x) => x.id === b.roundId);
  const names = b.cancelled ? 'ورقة ملغاة' : b.choices.map((id) => person(id)?.name || '؟').join(' ، ');
  return `#${b.id} (${b.team}، ${r ? r.title : '؟'}): ${names}`;
}

// The president vote is between the names retained by the latest nomination round
// (including any tied for the last place); the run-off is between candidates of the
// latest president vote. Returns null when there is no such earlier round.
function allowedCandidates(kind, exceptId) {
  const source = { president: 'nomination', runoff: 'president' }[kind];
  if (!source) return null;
  const prev = E.rounds.filter((r) => r.kind === source && r.id !== exceptId && !r.archived).sort((a, b) => b.id - a.id)[0];
  if (!prev) return null;
  const ids = kind === 'president'
    ? resultsFor(prev).rows.filter((x) => x.status === 'elected' || x.status === 'tied').map((x) => x.id)
    : prev.candidates;
  return { ids, title: prev.title };
}

function roundInput(body, existing) {
  const mode = body.mode === 'open' ? 'open' : 'list';
  const candidates = mode === 'list' ? [...new Set(list(body.candidates).map(Number))] : [];
  if (candidates.some((id) => !person(id))) bad('مرشح غير موجود في اللائحة');
  const blocked = candidates.map(person).find((p) => p.noVote);
  if (blocked) bad(`لا يمكن التصويت على «${blocked.name}»`);
  // A bureau re-vote can be on a single remaining candidate, who must still reach the majority.
  if (mode === 'list' && body.kind === 'bureau2' && !candidates.length) bad('يجب اختيار مرشح واحد على الأقل');
  if (mode === 'list' && body.kind !== 'bureau2' && candidates.length < 2) bad('يجب اختيار مرشحين اثنين على الأقل');
  const allowed = mode === 'list' ? allowedCandidates(String(body.kind || ''), existing && existing.id) : null;
  if (allowed && candidates.some((id) => !allowed.ids.includes(id))) {
    bad(`المرشحون في هذه الجولة يجب أن يكونوا من المحتفظ بهم في «${allowed.title}»`);
  }
  const min = intIn(body.min, 1, 20, 'الحد الأدنى');
  const max = intIn(body.max, min, 20, 'الحد الأقصى');
  if (mode === 'list' && max > candidates.length) bad('الحد الأقصى أكبر من عدد المرشحين');
  // Branch bureau: the branch head proposes 4 to 7 members, and each paper names 4 at most.
  if (EK === 'branch' && body.kind === 'bureau') {
    if (candidates.length < 4 || candidates.length > 7) bad('في انتخاب مكتب الفرع يرشح المسؤول من 4 إلى 7 أعضاء');
    if (max > 4) bad('في انتخاب مكتب الفرع يختار الأعضاء 4 أسماء على الأكثر');
  }
  const title = String(body.title || '').trim().slice(0, 120) || bad('عنوان الجولة فارغ');
  return Object.assign(existing || {}, {
    title, mode, candidates, min, max,
    kind: String(body.kind || 'custom').slice(0, 20),
    seats: intIn(body.seats, 1, 20, 'عدد المقاعد'),
    threshold: ['none', 'absolute', 'present'].includes(body.threshold) ? body.threshold : 'none',
  });
}

// ---------- API ----------
function handle(method, url, body, session, ip, election) {
  const seg = url.split('/').filter(Boolean).slice(1); // drop "api"
  const route = `${method} /${seg.join('/')}`;
  const sup = () => { if (!session || session.role !== 'supervisor') bad('غير مصرح', 401); };
  const any = () => { if (!session) bad('غير مصرح', 401); };
  // A team always works on the election its code belongs to; the supervisor chooses one.
  use(session && session.role === 'team' ? session.election : election);
  const log = (text) => record(session.team, text, EK);
  const id = Number(seg[1]);

  if (route === 'GET /public') {
    // Published rounds of both elections, the regional one first.
    const rounds = Object.keys(ELECTIONS).flatMap((key) => {
      use(key);
      return E.rounds.filter((r) => r.published).map((r) => {
        const results = resultsFor(r);
        // Free-nomination rounds only show who was retained, not every name written.
        if (r.mode === 'open') results.rows = results.rows.filter((x) => x.status === 'elected' || x.status === 'tied');
        return { id: r.id, title: r.title, kind: r.kind, mode: r.mode, seats: r.seats, election: key, electionTitle: ELECTIONS[key], results };
      });
    });
    return { ready: isSetup(), rounds };
  }

  if (route === 'POST /setup') {
    if (isSetup()) bad('تم الإعداد مسبقا');
    if (String(body.supervisorCode || '').length < 4) bad('رمز المشرف يجب أن يتكون من 4 رموز على الأقل');
    db.settings.supSalt = crypto.randomBytes(16).toString('hex');
    db.settings.supHash = hash(body.supervisorCode, db.settings.supSalt);
    save();
    return { ok: true };
  }

  if (route === 'POST /login') {
    if (!isSetup()) bad('لم يتم إعداد البرنامج بعد');
    let s;
    if (body.role === 'supervisor') {
      const h = hash(body.code || '', db.settings.supSalt);
      if (!crypto.timingSafeEqual(Buffer.from(h), Buffer.from(db.settings.supHash))) bad('الرمز غير صحيح', 401);
      s = { role: 'supervisor', team: 'المشرف' };
    } else {
      checkCodeBlock(ip);
      // Arabic digits and spaces are accepted, so the code can be typed as it is shown.
      const code = String(body.code || '').replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 0x660).replace(/\s/g, '');
      // The code tells which election the team counts for.
      const key = Object.keys(ELECTIONS).find((k) => store(k).teams.some((t) => t.code === code)) || wrongCode(ip);
      use(key);
      const team = E.teams.find((t) => t.code === code);
      if (teamInUse(team.name)) bad('هذا الفريق مفتوح على جهاز آخر. إذا تعطل ذلك الجهاز، اطلب من المشرف رمزا جديدا.', 409);
      codeTries.delete(ip);
      s = { role: 'team', team: team.name, election: key };
    }
    const token = crypto.randomBytes(24).toString('hex');
    db.sessions[token] = s;
    record(s.team, `دخول من الجهاز ${ip}`, s.election);
    save();
    return { token, ...s };
  }

  // Logging out frees the team, so it can be opened on another device.
  if (route === 'POST /logout') {
    any();
    for (const [token, s] of Object.entries(db.sessions)) if (s === session) delete db.sessions[token];
    record(session.team, `خروج من الجهاز ${ip}`, session.role === 'team' ? EK : undefined);
    save();
    return { ok: true };
  }

  // ----- shared (team + supervisor) -----
  if (route === 'GET /team/state') {
    any();
    const open = E.rounds.filter((r) => r.status === 'open');
    const openIds = new Set(open.map((r) => r.id));
    const mine = E.ballots.filter((b) => b.team === session.team && openIds.has(b.roundId));
    const isShort = shortChecker();
    const counts = {};
    const cancelled = {};
    for (const b of mine) {
      const into = b.cancelled || isShort(b) ? cancelled : counts;
      into[b.roundId] = (into[b.roundId] || 0) + 1;
    }
    return {
      team: session.team,
      election: EK,
      electionTitle: ELECTIONS[EK],
      rounds: open.map(({ id, title, mode, candidates, min, max }) => ({ id, title, mode, candidates, min, max })),
      people: E.people,
      counts,
      cancelled,
      recent: mine.slice(-15).reverse().map((b) => (isShort(b) ? { ...b, short: true } : b)),
    };
  }

  if (route === 'POST /people') {
    any();
    const prev = E.people.find((x) => norm(x.name) === norm(body.name || ''));
    const wasMember = prev?.isMember;
    const p = session.role === 'supervisor' ? addPerson(body.name, !!body.isMember) : addPerson(body.name, false, session.team);
    if (!prev) log(`${p.pending ? 'اسم جديد في انتظار المصادقة' : 'إضافة اسم'}: ${p.name}`);
    else if (p.isMember && !wasMember) log(`اعتماد عضو: ${p.name}`);
    save();
    return p;
  }

  if (route === 'POST /ballots') {
    any();
    const r = round(Number(body.roundId));
    if (r.status !== 'open') bad('هذه الجولة غير مفتوحة للإدخال');
    // Papers that are not accepted are set aside: only the supervisor counts them.
    if (body.cancelled) bad('الأوراق الملغاة يحسبها المشرف فقط', 403);
    const written = list(body.choices).map(Number);
    // Names written on the paper that are not candidates of this round: the team
    // counts them (body.ignored) without having to type them.
    let ignored = body.ignored === undefined ? 0 : intIn(body.ignored, 0, 20, 'الأسماء الخارجة عن اللائحة');
    if (written.length + ignored > 20) bad('عدد الأسماء في الورقة كبير جدا');
    for (const c of written) if (!person(c)) bad('اسم غير موجود');
    // A name that is not a candidate, or is written more than once, is removed from
    // the paper as if it was never written. The limits are then checked on the rest.
    // The same goes for a name on the list of people who cannot be voted for.
    const outside = written.filter((c) => person(c).noVote || (r.mode === 'list' && !r.candidates.includes(c)));
    ignored += outside.length;
    const { kept: choices, dropped } = splitDuplicates(written.filter((c) => !outside.includes(c)));
    if (choices.length < r.min || choices.length > r.max) {
      bad((dropped.length || ignored ? `بعد حذف الأسماء المكررة أو الخارجة عن اللائحة يبقى ${choices.length} من الأسماء. ` : '')
        + `عدد الأسماء يجب أن يكون بين ${r.min} و ${r.max}. ضع الورقة جانبا ليفحصها المشرف`);
    }
    if (shortChecker()({ roundId: r.id, choices })) {
      bad(`بعد حذف الأسماء المرفوضة يبقى أقل من ${r.min} أسماء. ضع الورقة جانبا ليفحصها المشرف`);
    }
    const b = { id: ++E.seq.b, roundId: r.id, team: session.team, choices, at: Date.now() };
    if (dropped.length) b.dropped = dropped;
    if (ignored) b.ignored = ignored;
    E.ballots.push(b);
    save();
    return b;
  }

  if (method === 'DELETE' && seg[0] === 'ballots') {
    any();
    const b = E.ballots.find((x) => x.id === id) || bad('الورقة غير موجودة', 404);
    if (round(b.roundId).archived) bad('هذه الورقة في الأرشيف ولا يمكن تغييرها', 403);
    if (session.role !== 'supervisor') {
      if (b.team !== session.team) bad('لا يمكن حذف ورقة فريق آخر', 403);
      if (round(b.roundId).status !== 'open') bad('الجولة مغلقة', 403);
      if (b.deleteRejected) bad('رفض المشرف حذف هذه الورقة', 403);
      // A team only asks: the paper stays counted until the supervisor accepts.
      if (!b.deleteRequest) log(`طلب حذف الورقة ${paperText(b)}`);
      b.deleteRequest = b.deleteRequest || Date.now();
      save();
      return { ok: true, requested: true };
    }
    log(`${b.deleteRequest ? 'قبول طلب حذف الورقة' : 'حذف الورقة'} ${paperText(b)}`);
    E.ballots = E.ballots.filter((x) => x !== b);
    save();
    return { ok: true };
  }

  // The supervisor rejects a team's request to delete a paper.
  if (method === 'PATCH' && seg[0] === 'ballots' && id) {
    sup();
    const b = E.ballots.find((x) => x.id === id) || bad('الورقة غير موجودة', 404);
    if (round(b.roundId).archived) bad('هذه الورقة في الأرشيف ولا يمكن تغييرها', 403);
    if (!b.deleteRequest) bad('لا يوجد طلب حذف لهذه الورقة');
    delete b.deleteRequest;
    b.deleteRejected = true;
    log(`رفض طلب حذف الورقة ${paperText(b)}`);
    save();
    return { ok: true };
  }

  // ----- supervisor only -----
  if (route === 'GET /history') {
    sup();
    // This election's changes and the app-wide events (supervisor logins and code).
    return db.log.filter((e) => !e.election || e.election === EK).reverse();
  }

  if (route === 'GET /admin/state') {
    sup();
    const isShort = shortChecker();
    const used = new Set();
    for (const b of E.ballots) [...b.choices, ...(b.dropped || [])].forEach((c) => used.add(c));
    for (const r of E.rounds) r.candidates.forEach((c) => used.add(c));
    // Counts on screen are for the rounds in progress; the archive keeps its own.
    const archived = archivedIds();
    const live = E.ballots.filter((b) => !archived.has(b.roundId));
    const inRounds = new Set();
    for (const b of live) [...b.choices, ...(b.dropped || [])].forEach((c) => inRounds.add(c));
    for (const r of E.rounds) if (!r.archived) r.candidates.forEach((c) => inRounds.add(c));
    return {
      election: EK,
      electionTitle: ELECTIONS[EK],
      settings: {
        expected: E.settings.expected, present: E.settings.present,
        absolute: majority(E.settings.expected), presentMajority: majority(E.settings.present),
      },
      people: E.people.map((p) => ({ ...p, used: used.has(p.id), inRounds: inRounds.has(p.id), papers: live.filter((b) => b.choices.includes(p.id)).length })),
      teams: E.teams.map((t) => {
        const mine = live.filter((b) => b.team === t.name);
        const cancelled = mine.filter((b) => b.cancelled || isShort(b)).length;
        return { ...t, ballots: mine.length - cancelled, cancelled, hasPapers: E.ballots.some((b) => b.team === t.name), inUse: teamInUse(t.name) };
      }),
      deleteRequests: live.filter((b) => b.deleteRequest)
        .map((b) => ({ ...b, roundTitle: E.rounds.find((r) => r.id === b.roundId)?.title || '؟' })),
      rounds: E.rounds.map((r) => {
        const perTeam = {};
        for (const b of E.ballots) {
          if (b.roundId !== r.id) continue;
          const t = perTeam[b.team] || (perTeam[b.team] = { valid: 0, cancelled: 0 });
          t[b.cancelled || isShort(b) ? 'cancelled' : 'valid']++;
        }
        return { ...r, results: resultsFor(r), perTeam };
      }),
    };
  }

  if (route === 'PUT /settings') {
    sup();
    const old = { expected: E.settings.expected, present: E.settings.present };
    if (body.expected !== undefined) E.settings.expected = intIn(body.expected, 1, 100000, 'العدد المقرر');
    if (body.present !== undefined) E.settings.present = intIn(body.present, 0, 100000, 'عدد الحاضرين');
    if (body.supervisorCode) {
      if (String(body.supervisorCode).length < 4) bad('رمز المشرف قصير جدا');
      db.settings.supHash = hash(body.supervisorCode, db.settings.supSalt);
      record(session.team, 'تغيير رمز المشرف');
    }
    if (E.settings.expected !== old.expected) log(`العدد المقرر حضورهم: ${old.expected} ← ${E.settings.expected}`);
    if (E.settings.present !== old.present) log(`عدد الحاضرين: ${old.present} ← ${E.settings.present}`);
    save();
    return { ok: true };
  }

  if (route === 'POST /teams') {
    sup();
    const team = addTeam();
    log(`إنشاء ${team.name}`);
    save();
    return team;
  }

  if (seg[0] === 'teams' && id) {
    sup();
    const team = E.teams.find((t) => t.id === id) || bad('الفريق غير موجود', 404);
    if (method === 'POST' && seg[2] === 'code') {
      // The old code stops working and whoever used it is logged out.
      team.code = newCode();
      endTeamSessions(team.name);
      log(`رمز جديد لـ${team.name}`);
      save();
      return team;
    }
    if (method === 'DELETE') {
      if (E.ballots.some((b) => b.team === team.name)) bad('لا يمكن حذف فريق أدخل أوراقا');
      E.teams = E.teams.filter((t) => t !== team);
      endTeamSessions(team.name);
      log(`حذف ${team.name}`);
      save();
      return { ok: true };
    }
  }

  if (route === 'POST /people/import') {
    sup();
    const names = pastedNames(body.text);
    const before = E.people.length;
    const outsiders = E.people.filter((p) => !p.isMember);
    names.forEach((n) => addPerson(n, true));
    const promoted = outsiders.filter((p) => p.isMember).map((p) => p.name);
    log(`إدخال لائحة الأعضاء: ${E.people.length - before} اسما جديدا من أصل ${names.length}`
      + (promoted.length ? ` · أصبحوا أعضاء: ${promoted.join(' ، ')}` : ''));
    save();
    return { added: E.people.length - before, total: names.length };
  }

  // Registered people who cannot be voted for. The expected and present counts are
  // separate numbers, so the majorities do not change. A name already on a paper or
  // a candidate list is left as it is and reported, so no entered vote changes.
  if (route === 'POST /people/no-vote') {
    sup();
    const names = pastedNames(body.text);
    if (names.some((n) => n.replace(/\s+/g, ' ').length > 80)) bad('الاسم طويل جدا');
    const marked = [];
    const refused = [];
    for (const n of names) {
      const prev = E.people.find((x) => norm(x.name) === norm(n));
      if (prev && personUsed(prev.id, true)) {
        if (!refused.includes(prev.name)) refused.push(prev.name);
        continue;
      }
      const p = addPerson(n, true);
      if (!p.noVote) { p.noVote = true; marked.push(p.name); }
    }
    if (marked.length) log(`منع التصويت على: ${marked.join(' ، ')}`);
    if (refused.length) log(`لم يمنع التصويت لورود الاسم في الأوراق أو المرشحين: ${refused.join(' ، ')}`);
    save();
    return { marked: marked.length, refused, total: names.length };
  }

  if (route === 'POST /people/merge') {
    sup();
    const from = person(Number(body.from)) || bad('الاسم غير موجود', 404);
    const to = person(Number(body.to)) || bad('الاسم غير موجود', 404);
    if (from === to) bad('لا يمكن دمج الاسم في نفسه');
    if (from.noVote && !to.noVote) bad(`«${from.name}» لا يمكن التصويت عليه: ادمج الاسم الآخر فيه`);
    if (to.noVote && E.rounds.some((r) => !r.archived && r.candidates.includes(from.id))) bad(`«${from.name}» مرشح في جولة، و«${to.name}» لا يمكن التصويت عليه`);
    const swap = (ids) => ids.map((c) => (c === from.id ? to.id : c));
    for (const r of E.rounds) r.candidates = [...new Set(swap(r.candidates))];
    // A paper that had both spellings now has the same name twice: the duplicate
    // rule applies, and a paper left under the minimum becomes a cancelled paper.
    const cancelled = {};
    for (const b of E.ballots) {
      if (b.cancelled) continue;
      // A name already removed as a duplicate stays removed, even if its other
      // spelling was written once: that person is now on the paper three times.
      const wasDropped = swap(b.dropped || []);
      const { kept, dropped } = splitDuplicates(swap(b.choices));
      b.dropped = [...new Set([...wasDropped, ...dropped])];
      b.choices = kept.filter((c) => !b.dropped.includes(c));
      // Merged into someone who cannot be voted for: the name leaves the paper.
      if (to.noVote && !round(b.roundId).archived && (b.choices.includes(to.id) || b.dropped.includes(to.id))) {
        b.choices = b.choices.filter((c) => c !== to.id);
        b.dropped = b.dropped.filter((c) => c !== to.id);
        b.ignored = (b.ignored || 0) + 1;
      }
      if (!b.dropped.length) delete b.dropped;
      const r = E.rounds.find((x) => x.id === b.roundId);
      if (r && b.choices.length < r.min) {
        cancelled[r.title] = (cancelled[r.title] || 0) + 1;
        Object.assign(b, { choices: [], cancelled: true, cancelledByMerge: true });
        delete b.dropped;
        delete b.ignored;
      }
    }
    const lost = Object.values(cancelled).reduce((a, n) => a + n, 0);
    log(`دمج «${from.name}» في «${to.name}»` + (lost ? ` · أوراق أصبحت ملغاة: ${lost}` : ''));
    E.people = E.people.filter((p) => p !== from);
    save();
    return { ok: true, cancelled };
  }

  if (seg[0] === 'people' && id) {
    sup();
    const p = person(id) || bad('الاسم غير موجود', 404);
    if (method === 'PATCH') {
      const changes = [];
      const noVote = body.noVote === undefined ? undefined : !!body.noVote;
      if (noVote && !p.noVote && personUsed(p.id, true)) bad('لا يمكن منع التصويت على اسم ورد في أوراق التصويت أو في لائحة مرشحين');
      if (body.isMember !== undefined) {
        // Accepting or rejecting a name added by a team settles it.
        const was = { isMember: p.isMember, pending: p.pending };
        p.isMember = !!body.isMember;
        delete p.pending;
        if (was.pending) changes.push(`${p.isMember ? 'مصادقة على اسم' : 'رفض اسم'}: ${p.name}`);
        else if (was.isMember !== p.isMember) changes.push(`${p.isMember ? 'اعتماد عضو' : 'إزالة العضوية'}: ${p.name}`);
      }
      if (noVote !== undefined && noVote !== !!p.noVote) {
        if (noVote) { p.noVote = true; p.isMember = true; delete p.pending; } else delete p.noVote;
        changes.push(`${noVote ? 'منع التصويت على' : 'السماح بالتصويت على'}: ${p.name}`);
      }
      if (body.name !== undefined) {
        const name = String(body.name).replace(/\s+/g, ' ').trim() || bad('الاسم فارغ');
        if (E.people.some((x) => x !== p && norm(x.name) === norm(name))) bad('هذا الاسم موجود مسبقا');
        const oldName = p.name;
        p.name = name.slice(0, 80);
        if (p.name !== oldName) changes.push(`تصحيح الاسم: ${oldName} ← ${p.name}`);
      }
      changes.forEach(log);
      save();
      return p;
    }
    if (method === 'DELETE') {
      if (personUsed(p.id)) bad('لا يمكن حذف اسم ورد في أوراق التصويت أو في لائحة مرشحين');
      E.people = E.people.filter((x) => x !== p);
      log(`حذف الاسم: ${p.name}`);
      save();
      return { ok: true };
    }
  }

  if (route === 'POST /rounds') {
    sup();
    const r = roundInput(body);
    Object.assign(r, { id: ++E.seq.r, status: 'draft', published: false, void: 0 });
    E.rounds.push(r);
    log(`إنشاء الجولة: ${r.title}`);
    save();
    return r;
  }

  if (seg[0] === 'rounds' && id) {
    sup();
    const r = round(id);
    if (method === 'GET' && seg[2] === 'ballots') {
      const isShort = shortChecker();
      return E.ballots.filter((b) => b.roundId === r.id).map((b) => (isShort(b) ? { ...b, short: true } : b));
    }
    if (method === 'POST' && seg[2] === 'restore') {
      if (!r.archived) bad('هذه الجولة ليست في الأرشيف');
      const written = E.ballots.filter((b) => b.roundId === r.id).flatMap((b) => [...b.choices, ...(b.dropped || [])]);
      const blocked = [...new Set([...r.candidates, ...written])].map(person).filter((p) => p?.noVote);
      if (blocked.length) bad(`لا يمكن استرجاع الجولة: لا يمكن التصويت على ${blocked.map((p) => p.name).join(' ، ')}`);
      delete r.archived;
      log(`استرجاع الجولة من الأرشيف: ${r.title}`);
      save();
      return r;
    }
    if (r.archived) bad('هذه الجولة في الأرشيف: استرجعها أولا', 403);
    // Rounds are never erased: the round, its papers and its results stay saved.
    if (method === 'POST' && seg[2] === 'archive') {
      if (r.status === 'open') { r.frozen = countsNow(); r.status = 'closed'; }
      r.published = false;
      const papers = E.ballots.filter((b) => b.roundId === r.id).length;
      r.archived = { at: Date.now(), by: session.team, papers, results: resultsFor(r) };
      log(`أرشفة الجولة: ${r.title} مع ${papers} ورقة`);
      save();
      return r;
    }
    if (method === 'PATCH') {
      const changes = [];
      if (body.status !== undefined) {
        if (!['draft', 'open', 'closed'].includes(body.status)) bad('حالة غير صالحة');
        // One round at a time, so a team cannot enter a paper in the wrong round.
        if (body.status === 'open' && r.status !== 'open') {
          const other = E.rounds.find((x) => x !== r && x.status === 'open');
          if (other) bad(`أغلق أولا الجولة المفتوحة: «${other.title}»`);
        }
        const wasStatus = r.status;
        if (body.status === 'closed' && r.status !== 'closed') r.frozen = countsNow();
        if (body.status !== 'closed') delete r.frozen;
        r.status = body.status;
        if (r.status !== wasStatus) {
          if (r.status === 'open') changes.push(`${wasStatus === 'closed' ? 'إعادة فتح' : 'فتح'} الجولة: ${r.title}`);
          else if (r.status === 'closed') {
            const res = resultsFor(r);
            changes.push(`إغلاق الجولة: ${r.title} (${res.valid} صحيحة، ${res.void} ملغاة)`);
          } else changes.push(`إرجاع الجولة إلى «لم تفتح بعد»: ${r.title}`);
        }
      }
      if (body.published !== undefined && r.published !== !!body.published) {
        r.published = !!body.published;
        changes.push(`${r.published ? 'نشر' : 'إخفاء'} نتيجة الجولة: ${r.title}`);
      }
      if (body.void !== undefined) {
        const was = r.void || 0;
        r.void = intIn(body.void, 0, 100000, 'الأوراق الملغاة');
        if (r.void !== was) changes.push(`الأوراق الملغاة في «${r.title}»: ${was} ← ${r.void}`);
      }
      if (body.config) {
        if (E.ballots.some((b) => b.roundId === r.id)) bad('لا يمكن تعديل جولة تم إدخال أوراقها');
        roundInput(body.config, r);
        changes.push(`تعديل الجولة: ${r.title}`);
      }
      changes.forEach(log);
      save();
      return r;
    }
  }

  bad('المسار غير موجود', 404);
}

// ---------- HTTP ----------
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

function serveStatic(req, res) {
  let p;
  try { p = decodeURIComponent(req.url.split('?')[0]); } catch { res.writeHead(400).end(); return; }
  if (p === '/') p = '/index.html';
  if (!path.extname(p)) p += '.html';
  const file = path.join(PUBLIC, path.normalize(p));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found'); return; }
    res.writeHead(200, {
      'Content-Type': (TYPES[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8',
      'Cache-Control': 'no-cache',
    }).end(data);
  });
}

function onRequest(req, res) {
  if (!req.url.startsWith('/api/')) return serveStatic(req, res);
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > 1e6) req.destroy(); else chunks.push(c);
  });
  req.on('end', () => {
    let status = 200;
    let out;
    try {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      // Own keys only: a token such as "__proto__" must not match anything.
      const token = req.headers['x-token'];
      const session = Object.hasOwn(db.sessions, token) ? db.sessions[token] : null;
      const ip = String(req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
      out = handle(req.method, req.url.split('?')[0], body || {}, session, ip, req.headers['x-election']);
    } catch (e) {
      status = e.status || (e instanceof SyntaxError ? 400 : 500);
      if (status === 500) console.error(e);
      out = { error: e.status ? e.message : 'خطأ في الخادم' };
    }
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(out));
  });
}

// HTTPS is used when a certificate exists (create it with ./make-cert.sh).
const CERT_DIR = process.env.CERT_DIR || path.join(__dirname, 'certs');
const certFile = path.join(CERT_DIR, 'cert.pem');
const keyFile = path.join(CERT_DIR, 'key.pem');
const secure = fs.existsSync(certFile) && fs.existsSync(keyFile);
const scheme = secure ? 'https' : 'http';

let server;
if (secure) {
  const tls = require('https').createServer({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) }, onRequest);
  // Same port for both: someone who types http:// is sent to https://.
  const redirect = http.createServer((req, res) => {
    res.writeHead(307, { Location: `https://${req.headers.host || 'localhost:' + PORT}${req.url}` }).end();
  });
  server = require('net').createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', (first) => {
      socket.pause();
      socket.unshift(first);
      (first[0] === 22 ? tls : redirect).emit('connection', socket); // 22 = TLS handshake
      process.nextTick(() => socket.resume());
    });
  });
} else {
  server = http.createServer(onRequest);
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\nVote counting app is running${secure ? ' (HTTPS)' : ''}.\n  This computer:  ${scheme}://localhost:${PORT}`);
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (/^(docker|br-|veth|virbr)/.test(name)) continue;
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`  Other computers: ${scheme}://${a.address}:${PORT}`);
    }
  }
  if (!secure) console.log('\n  For HTTPS, run ./make-cert.sh then start again.');
  console.log('\n  Counting teams: /team   Supervisor: /admin   Public results: /\n');
});
