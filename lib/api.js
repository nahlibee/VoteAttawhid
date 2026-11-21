'use strict';
// The API: one table of routes, each with who may call it.
const crypto = require('crypto');
const { norm, cleanName } = require('./results');
const { bad } = require('./errors');
const audit = require('./audit');
const auth = require('./auth');
const el = require('./election');

const PUBLIC = 'public';
const LOGGED_IN = 'any';
const SUPERVISOR = 'supervisor';

const SUPERVISOR_NAME = 'المشرف';

function createApi({ store, config }) {
  const db = store.db;
  const ttl = config.sessionTtlMs;
  const teamTries = new auth.Throttle(config.maxTries, config.blockMs);
  const supervisorTries = new auth.Throttle(config.maxTries, config.blockMs);
  const allTeamTries = new auth.GlobalLimit(config.globalMaxTries);
  // Needed for a first setup from another device; printed in the server's terminal.
  const setupKey = crypto.randomBytes(9).toString('base64url');

  const isSetup = () => !!db.settings.supHash;
  const record = (who, text) => audit.append(db.log, who, text);
  const logAs = (ctx) => (text) => record(ctx.session.team, text);

  // Runs a change to the member list and reports any closed round whose outcome it altered.
  function watchingOutcomes(ctx, fn) {
    const before = el.closedOutcomes(db);
    const out = fn();
    const changed = el.changedOutcomes(db, before);
    for (const r of changed) record(ctx.session.team, `تنبيه: تغيرت نتيجة جولة مغلقة: ${r.title}`);
    return changed.length ? { ...out, changedRounds: changed.map((r) => r.title) } : out;
  }

  function wrongSupervisorCode(ip) {
    const blocked = supervisorTries.fail(ip);
    bad('الرمز غير صحيح', 401, blocked ? { who: 'النظام', text: `حظر مؤقت للجهاز ${ip} بعد رموز مشرف خاطئة` } : undefined);
  }

  function wrongTeamCode(ip) {
    const blocked = teamTries.fail(ip);
    const flood = allTeamTries.fail();
    const text = blocked ? `حظر مؤقت للجهاز ${ip} بعد ${config.maxTries} رموز خاطئة`
      : flood ? 'حظر مؤقت لدخول الفرق: محاولات خاطئة كثيرة من عدة أجهزة' : null;
    bad('الرمز غير صحيح', 401, text ? { who: 'النظام', text } : undefined);
  }

  function startSession(ctx, role, team) {
    auth.purgeExpired(db, ttl);
    const token = auth.createSession(db, role, team);
    record(team, `دخول من الجهاز ${ctx.ip}`);
    return { token, role, team };
  }

  // ---------- login ----------
  async function setup(ctx) {
    if (isSetup()) bad('تم الإعداد مسبقا');
    if (!ctx.isLocal && ctx.body.setupKey !== setupKey) {
      bad('الإعداد الأول يتم من الحاسوب الذي يشغل البرنامج، أو بمفتاح الإعداد الظاهر في نافذة تشغيله.', 403);
    }
    const code = auth.validateNewCode(ctx.body.supervisorCode);
    const credentials = await auth.newCredentials(code);
    return store.transaction(() => {
      if (isSetup()) bad('تم الإعداد مسبقا');
      Object.assign(db.settings, credentials);
      return { ok: true };
    });
  }

  async function login(ctx) {
    if (!isSetup()) bad('لم يتم إعداد البرنامج بعد');
    const { body, ip } = ctx;
    if (body.role === 'supervisor') {
      supervisorTries.check(ip);
      if (!(await auth.checkSupervisorCode(body.code, db.settings))) wrongSupervisorCode(ip);
      supervisorTries.clear(ip);
      return store.transaction(() => startSession(ctx, SUPERVISOR, SUPERVISOR_NAME));
    }
    teamTries.check(ip);
    allTeamTries.check();
    const team = auth.findTeamByCode(db.teams, auth.cleanTeamCode(body.code)) || wrongTeamCode(ip);
    return store.transaction(() => {
      auth.purgeExpired(db, ttl);
      if (el.teamInUse(db, team.name, ttl)) bad('هذا الفريق مفتوح على جهاز آخر. إذا تعطل ذلك الجهاز، اطلب من المشرف رمزا جديدا.', 409);
      teamTries.clear(ip);
      return startSession(ctx, 'team', team.name);
    });
  }

  // Logging out frees the team, so it can be opened on another device.
  function logout(ctx) {
    auth.endSessions(db, (s, key) => key === ctx.sessionKey);
    record(ctx.session.team, `خروج من الجهاز ${ctx.ip}`);
    return { ok: true };
  }

  // ---------- settings ----------
  async function putSettings(ctx) {
    const { body } = ctx;
    let credentials = null;
    if (body.supervisorCode) {
      const code = auth.validateNewCode(body.supervisorCode);
      // A session left open on a device is not enough to take the account over.
      supervisorTries.check(ctx.ip);
      if (!(await auth.checkSupervisorCode(body.currentCode, db.settings))) {
        const blocked = supervisorTries.fail(ctx.ip);
        bad('الرمز الحالي غير صحيح', 403, blocked ? { who: 'النظام', text: `حظر مؤقت للجهاز ${ctx.ip} بعد رموز مشرف خاطئة` } : undefined);
      }
      supervisorTries.clear(ctx.ip);
      credentials = await auth.newCredentials(code);
    }
    return store.transaction(() => {
      const log = logAs(ctx);
      const s = db.settings;
      const old = { expected: s.expected, present: s.present };
      if (body.expected !== undefined) s.expected = el.intIn(body.expected, 1, 100000, 'العدد المقرر');
      if (body.present !== undefined) s.present = el.intIn(body.present, 0, 100000, 'عدد الحاضرين');
      if (credentials) {
        Object.assign(s, credentials);
        // Every other supervisor login ends with the old code.
        auth.endSessions(db, (x, key) => x.role === 'supervisor' && key !== ctx.sessionKey);
        log('تغيير رمز المشرف');
      }
      if (s.expected !== old.expected) log(`العدد المقرر حضورهم: ${old.expected} ← ${s.expected}`);
      if (s.present !== old.present) log(`عدد الحاضرين: ${old.present} ← ${s.present}`);
      return { ok: true };
    });
  }

  // ---------- people ----------
  function postPerson(ctx) {
    const { body, session } = ctx;
    const log = logAs(ctx);
    const given = cleanName(body.name);
    const prev = db.people.find((x) => norm(x.name) === norm(given));
    const wasMember = prev?.isMember;
    return watchingOutcomes(ctx, () => {
      const p = session.role === 'supervisor' ? el.addPerson(db, body.name, !!body.isMember) : el.addPerson(db, body.name, false, session.team);
      if (!prev) log(`${p.pending ? 'اسم جديد في انتظار المصادقة' : 'إضافة اسم'}: ${p.name}`);
      else if (p.isMember && !wasMember) log(`اعتماد عضو: ${p.name}`);
      return p;
    });
  }

  function importPeople(ctx) {
    const names = String(ctx.body.text || '').split(/[\r\n]+/).map((s) => s.split('\t')[0].trim()).filter(Boolean);
    if (names.length > 5000) bad('اللائحة طويلة جدا');
    const tooLong = names.find((n) => cleanName(n).length > 80);
    if (tooLong) bad(`اسم طويل جدا في اللائحة: «${cleanName(tooLong).slice(0, 40)}…». لم تتم إضافة أي اسم.`);
    return watchingOutcomes(ctx, () => {
      const before = db.people.length;
      const outsiders = db.people.filter((p) => !p.isMember);
      names.forEach((n) => el.addPerson(db, n, true));
      const promoted = outsiders.filter((p) => p.isMember).map((p) => p.name);
      record(ctx.session.team, `إدخال لائحة الأعضاء: ${db.people.length - before} اسما جديدا من أصل ${names.length}`
        + (promoted.length ? ` · أصبحوا أعضاء: ${promoted.join(' ، ')}` : ''));
      return { added: db.people.length - before, total: names.length };
    });
  }

  function mergePeople(ctx) {
    const from = el.person(db, Number(ctx.body.from)) || bad('الاسم غير موجود', 404);
    const to = el.person(db, Number(ctx.body.to)) || bad('الاسم غير موجود', 404);
    if (from === to) bad('لا يمكن دمج الاسم في نفسه');
    return watchingOutcomes(ctx, () => {
      const cancelled = el.mergePeople(db, from, to);
      const lost = Object.values(cancelled).reduce((a, n) => a + n, 0);
      record(ctx.session.team, `دمج «${from.name}» في «${to.name}»` + (lost ? ` · أوراق أصبحت ملغاة: ${lost}` : ''));
      return { ok: true, cancelled };
    });
  }

  function patchPerson(ctx) {
    const { body } = ctx;
    const p = el.person(db, ctx.id) || bad('الاسم غير موجود', 404);
    return watchingOutcomes(ctx, () => {
      const changes = [];
      if (body.isMember !== undefined) {
        // Accepting or rejecting a name added by a team settles it.
        const was = { isMember: p.isMember, pending: p.pending };
        p.isMember = !!body.isMember;
        delete p.pending;
        if (was.pending) changes.push(`${p.isMember ? 'مصادقة على اسم' : 'رفض اسم'}: ${p.name}`);
        else if (was.isMember !== p.isMember) changes.push(`${p.isMember ? 'اعتماد عضو' : 'إزالة العضوية'}: ${p.name}`);
      }
      if (body.name !== undefined) {
        const name = cleanName(body.name) || bad('الاسم فارغ');
        if (name.length > 80) bad('الاسم طويل جدا');
        if (db.people.some((x) => x !== p && norm(x.name) === norm(name))) bad('هذا الاسم موجود مسبقا');
        const oldName = p.name;
        p.name = name;
        if (p.name !== oldName) changes.push(`تصحيح الاسم: ${oldName} ← ${p.name}`);
      }
      changes.forEach(logAs(ctx));
      return { ...p };
    });
  }

  function deletePerson(ctx) {
    const p = el.person(db, ctx.id) || bad('الاسم غير موجود', 404);
    if (el.personUsed(db, p.id)) bad('لا يمكن حذف اسم ورد في أوراق التصويت أو في لائحة مرشحين');
    db.people.splice(db.people.indexOf(p), 1);
    record(ctx.session.team, `حذف الاسم: ${p.name}`);
    return { ok: true };
  }

  // ---------- papers ----------
  function deleteBallot(ctx) {
    const { session } = ctx;
    const log = logAs(ctx);
    const b = el.findBallot(db, ctx.id);
    const r = el.findRound(db, b.roundId);
    if (session.role !== 'supervisor') {
      if (b.team !== session.team) bad('لا يمكن حذف ورقة فريق آخر', 403);
      if (r.status !== 'open') bad('الجولة مغلقة', 403);
      if (b.deleteRejected) bad('رفض المشرف حذف هذه الورقة', 403);
      // A team only asks: the paper stays counted until the supervisor accepts.
      if (!b.deleteRequest) log(`طلب حذف الورقة ${el.paperText(db, b)}`);
      b.deleteRequest = b.deleteRequest || Date.now();
      return { ok: true, requested: true };
    }
    // A decided count only changes through a visible, recorded reopening.
    if (r.status === 'closed') bad('الجولة مغلقة: أعد فتح الإدخال أولا لحذف ورقة منها.', 409);
    log(`${b.deleteRequest ? 'قبول طلب حذف الورقة' : 'حذف الورقة'} ${el.paperText(db, b)}`);
    db.ballots.splice(db.ballots.indexOf(b), 1);
    return { ok: true };
  }

  // The supervisor rejects a team's request to delete a paper.
  function rejectDelete(ctx) {
    const b = el.findBallot(db, ctx.id);
    if (!b.deleteRequest) bad('لا يوجد طلب حذف لهذه الورقة');
    delete b.deleteRequest;
    b.deleteRejected = true;
    record(ctx.session.team, `رفض طلب حذف الورقة ${el.paperText(db, b)}`);
    return { ok: true };
  }

  // ---------- teams ----------
  const findTeam = (id) => db.teams.find((t) => t.id === id) || bad('الفريق غير موجود', 404);

  function newCode(ctx) {
    const team = findTeam(ctx.id);
    // The old code stops working and whoever used it is logged out.
    team.code = auth.newTeamCode(db.teams);
    el.endTeamSessions(db, team.name);
    record(ctx.session.team, `رمز جديد لـ${team.name}`);
    return { ...team };
  }

  function deleteTeam(ctx) {
    const team = findTeam(ctx.id);
    if (db.ballots.some((b) => b.team === team.name)) bad('لا يمكن حذف فريق أدخل أوراقا');
    db.teams.splice(db.teams.indexOf(team), 1);
    el.endTeamSessions(db, team.name);
    record(ctx.session.team, `حذف ${team.name}`);
    return { ok: true };
  }

  // ---------- rounds ----------
  function deleteRound(ctx) {
    const r = el.findRound(db, ctx.id);
    const papers = db.ballots.filter((b) => b.roundId === r.id).length;
    // The one action that erases papers: a copy of the data is kept first.
    if (papers) store.backup(store.persisted, 'before-delete');
    record(ctx.session.team, `حذف الجولة: ${r.title} مع ${papers} ورقة`);
    db.rounds.splice(db.rounds.indexOf(r), 1);
    db.ballots = db.ballots.filter((b) => b.roundId !== r.id);
    return { ok: true };
  }

  // method, path, who, handler, and whether the handler manages its own save.
  const routes = [
    ['GET', '/public', PUBLIC, () => el.publicState(db, isSetup())],
    ['GET', '/setup/status', PUBLIC, (ctx) => ({ ready: isSetup(), needsKey: !isSetup() && !ctx.isLocal })],
    ['POST', '/setup', PUBLIC, setup, true],
    ['POST', '/login', PUBLIC, login, true],
    ['POST', '/logout', LOGGED_IN, logout],

    ['GET', '/team/state', LOGGED_IN, (ctx) => el.teamState(db, ctx.session)],
    ['POST', '/people', LOGGED_IN, postPerson],
    ['POST', '/ballots', LOGGED_IN, (ctx) => el.addBallot(db, ctx.session, ctx.body)],
    ['DELETE', '/ballots/:id', LOGGED_IN, deleteBallot],
    ['PATCH', '/ballots/:id', SUPERVISOR, rejectDelete],

    ['GET', '/history', SUPERVISOR, () => db.log.slice().reverse()],
    ['GET', '/audit', SUPERVISOR, () => el.auditReport(db)],
    ['GET', '/admin/state', SUPERVISOR, () => ({ ...el.adminState(db, ttl), mirror: store.mirror })],
    ['PUT', '/settings', SUPERVISOR, putSettings, true],

    ['POST', '/teams', SUPERVISOR, (ctx) => {
      const team = el.addTeam(db);
      record(ctx.session.team, `إنشاء ${team.name}`);
      return { ...team };
    }],
    ['POST', '/teams/:id/code', SUPERVISOR, newCode],
    ['DELETE', '/teams/:id', SUPERVISOR, deleteTeam],

    ['POST', '/people/import', SUPERVISOR, importPeople],
    ['POST', '/people/merge', SUPERVISOR, mergePeople],
    ['PATCH', '/people/:id', SUPERVISOR, patchPerson],
    ['DELETE', '/people/:id', SUPERVISOR, deletePerson],

    ['POST', '/rounds', SUPERVISOR, (ctx) => {
      const r = el.createRound(db, ctx.body);
      record(ctx.session.team, `إنشاء الجولة: ${r.title}`);
      return { ...r };
    }],
    ['GET', '/rounds/:id/ballots', SUPERVISOR, (ctx) => el.roundBallots(db, el.findRound(db, ctx.id))],
    ['PATCH', '/rounds/:id', SUPERVISOR, (ctx) => ({ ...el.changeRound(db, el.findRound(db, ctx.id), ctx.body, logAs(ctx)) })],
    ['DELETE', '/rounds/:id', SUPERVISOR, deleteRound],
  ].map(([method, pattern, access, handler, managesSave]) => ({
    method, access, handler, managesSave, parts: pattern.split('/').filter(Boolean),
  }));

  function match(method, segments) {
    for (const route of routes) {
      if (route.method !== method || route.parts.length !== segments.length) continue;
      let id;
      const same = route.parts.every((part, i) => {
        if (part !== ':id') return part === segments[i];
        if (!/^[1-9]\d{0,14}$/.test(segments[i])) return false;
        id = Number(segments[i]);
        return true;
      });
      if (same) return { route, id };
    }
    return null;
  }

  // A refused request still leaves its security line in the history.
  function keepAudit(e) {
    if (e && e.audit) {
      try { store.transaction(() => record(e.audit.who, e.audit.text)); } catch (err) { console.error(err); }
    }
  }

  async function handle({ method, path, body, token, ip, isLocal }) {
    const segments = path.split('/').filter(Boolean).slice(1); // drop "api"
    const found = match(method, segments) || bad('المسار غير موجود', 404);
    const { route, id } = found;
    const session = auth.findSession(db, token, ttl);
    if (route.access !== PUBLIC && !session) bad('غير مصرح', 401);
    if (route.access === SUPERVISOR && session.role !== 'supervisor') bad('غير مصرح', 401);
    const ctx = { body, session, sessionKey: session ? auth.sessionKey(token) : null, ip, isLocal, id };
    try {
      if (method === 'GET' || route.managesSave) return await route.handler(ctx);
      return store.transaction(() => route.handler(ctx));
    } catch (e) {
      keepAudit(e);
      throw e;
    }
  }

  return { handle, isSetup, setupKey };
}

module.exports = { createApi };
