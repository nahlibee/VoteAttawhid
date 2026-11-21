'use strict';
// Regression tests for the security and data-integrity review. Each one reproduces
// a flaw found in the earlier version. Servers run on spare ports with throwaway
// data folders, so real votes are never touched. IDs match docs/TEST_PLAN.md.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const tls = require('tls');
const vm = require('vm');
const { execFileSync } = require('child_process');
const results = require('../lib/results');
const { certificateWarnings } = require('../lib/http');

const ROOT = path.join(__dirname, '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vote-sec-'));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function startServer(dir, env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, CERT_DIR: path.join(dir, 'no-certs'), LOGIN_MAX_TRIES: '100000', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start: ' + log)), 8000);
    const onData = (d) => { log += d; if (log.includes('Public results')) { clearTimeout(timer); resolve(); } };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', () => { clearTimeout(timer); reject(new Error('server exited: ' + log)); });
  });
  const stop = () => new Promise((resolve) => {
    child.removeAllListeners('exit');
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.on('exit', resolve);
    child.kill();
  });
  return { port, stop, alive: () => child.exitCode === null && child.signalCode === null, log: () => log };
}

function raw(port, { method = 'GET', path: p = '/', body, token, headers = {}, from }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path: p, ...(from ? { localAddress: from } : {}),
      headers: { 'Content-Type': 'application/json', ...(token ? { 'x-token': token } : {}), ...headers },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let data = null;
        try { data = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, data, text, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

const CODE = 'super1';
const LIST = { kind: 'custom', title: 'جولة', mode: 'list', candidates: [1, 2, 3], min: 1, max: 1, seats: 1, threshold: 'none' };

// A prepared election: three members, two logged-in teams.
async function prepared(env) {
  const dir = tmp();
  const srv = await startServer(dir, env);
  const api = (method, p, body, token, extra = {}) => raw(srv.port, { method, path: '/api' + p, body, token, ...extra });
  await api('POST', '/setup', { supervisorCode: CODE });
  const sup = (await api('POST', '/login', { role: 'supervisor', code: CODE })).data.token;
  await api('POST', '/people/import', { text: 'أحمد العلوي\nمحمد بنعلي\nفاطمة الزهراء' }, sup);
  const a = (await api('POST', '/teams', undefined, sup)).data;
  const b = (await api('POST', '/teams', undefined, sup)).data;
  const team1 = (await api('POST', '/login', { role: 'team', code: a.code })).data.token;
  const team2 = (await api('POST', '/login', { role: 'team', code: b.code })).data.token;
  const openRound = async (cfg = LIST) => {
    const r = (await api('POST', '/rounds', cfg, sup)).data;
    await api('PATCH', `/rounds/${r.id}`, { status: 'open' }, sup);
    return r.id;
  };
  const state = async () => (await api('GET', '/admin/state', undefined, sup)).data;
  const done = async () => { await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { dir, srv, api, sup, team1, team2, openRound, state, done };
}

describe('Attacks from the network', () => {
  let e;
  before(async () => { e = await prepared(); });
  after(() => e.done());

  test('X01 no address can crash the server', async () => {
    for (const p of ['/%00', '/%00.html', '/a%00b', '/..%00/x', '//', '/%2f%2f', '/api/%00', '/api/rounds/%00']) {
      await raw(e.srv.port, { path: p });
      assert.ok(e.srv.alive(), `server stopped on ${p}`);
    }
    assert.equal((await raw(e.srv.port, { path: '/%00' })).status, 400);
    assert.equal((await raw(e.srv.port, { path: '/' })).status, 200);
  });

  test('X02 a web page of another site cannot act on the app', async () => {
    const plain = await e.api('POST', '/login', JSON.stringify({ role: 'supervisor', code: CODE }), undefined, { headers: { 'Content-Type': 'text/plain' } });
    assert.equal(plain.status, 415, 'form-style body refused');
    const foreign = await e.api('POST', '/login', { role: 'supervisor', code: CODE }, undefined, { headers: { Origin: 'https://evil.example' } });
    assert.equal(foreign.status, 403, 'foreign origin refused');
    const own = await e.api('POST', '/login', { role: 'supervisor', code: CODE }, undefined, { headers: { Origin: `http://127.0.0.1:${e.srv.port}` } });
    assert.equal(own.status, 200, 'the app itself still works');
  });

  test('X02b behind a proxy, only the declared public address is accepted', async () => {
    const dir = tmp();
    const srv = await startServer(dir, { ALLOWED_ORIGINS: 'https://vote.example', TRUST_PROXY: '1', LOGIN_MAX_TRIES: '2', LOGIN_BLOCK_MS: '60000' });
    const call = (body, headers) => raw(srv.port, { method: 'POST', path: '/api/login', body, headers });
    try {
      await raw(srv.port, { method: 'POST', path: '/api/setup', body: { supervisorCode: CODE } });
      assert.equal((await call({ role: 'supervisor', code: CODE }, { Origin: 'https://vote.example' })).status, 200);
      assert.equal((await call({ role: 'supervisor', code: CODE }, { Origin: 'https://evil.example' })).status, 403);
      // Wrong codes are limited per real device, not per proxy.
      for (let i = 0; i < 2; i++) await call({ role: 'supervisor', code: 'wrong' + i }, { 'X-Forwarded-For': '10.0.0.1' });
      assert.equal((await call({ role: 'supervisor', code: CODE }, { 'X-Forwarded-For': '10.0.0.1' })).status, 429);
      assert.equal((await call({ role: 'supervisor', code: CODE }, { 'X-Forwarded-For': '10.0.0.2' })).status, 200);
      assert.equal((await call({ role: 'supervisor', code: CODE }, { 'X-Forwarded-For': '10.0.0.1, 10.0.0.3' })).status, 200, 'the last hop is the one that counts');
    } finally {
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('X03 every response carries the security headers', async () => {
    for (const p of ['/', '/admin', '/api/public', '/nothing']) {
      const { headers } = await raw(e.srv.port, { path: p });
      assert.match(headers['content-security-policy'], /script-src 'self'/, p);
      assert.doesNotMatch(headers['content-security-policy'], /unsafe/, p);
      assert.equal(headers['x-content-type-options'], 'nosniff', p);
      assert.equal(headers['x-frame-options'], 'DENY', p);
    }
  });

  test('X04 only pages and assets are served, with GET', async () => {
    assert.equal((await raw(e.srv.port, { method: 'POST', path: '/admin', body: '{}' })).status, 405);
    assert.equal((await raw(e.srv.port, { method: 'DELETE', path: '/app.css' })).status, 405);
  });

  test('X05 an oversized request is refused and the server keeps running', async () => {
    const r = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: e.srv.port, method: 'POST', path: '/api/login', headers: { 'Content-Type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', () => resolve('closed'));
      req.write('x'.repeat(1200000));
      req.end();
    });
    assert.ok(r === 413 || r === 'closed', String(r));
    assert.equal((await e.api('GET', '/public')).status, 200);
  });

  test('X06 values of the wrong type are refused', async () => {
    for (const present of [true, '', [], [5], {}, null]) {
      assert.equal((await e.api('PUT', '/settings', { present }, e.sup)).status, 400, JSON.stringify(present));
    }
    for (const body of ['5', '[]', 'null', '"x"']) {
      assert.notEqual((await e.api('POST', '/login', body)).status, 500, body);
    }
    assert.equal((await e.api('GET', '/rounds/1e3/ballots', undefined, e.sup)).status, 404);
  });

  test('X07 a very long code does not reach the slow hashing', async () => {
    const started = Date.now();
    assert.equal((await e.api('POST', '/login', { role: 'supervisor', code: 'a'.repeat(500000) })).status, 401);
    assert.ok(Date.now() - started < 1000);
  });
});

describe('First setup', () => {
  test('X08 from another device it needs the key shown on the server', async () => {
    const dir = tmp();
    const srv = await startServer(dir);
    const remote = { headers: { 'X-Forwarded-For': '192.168.1.50' } };
    const call = (method, p, body, extra) => raw(srv.port, { method, path: '/api' + p, body, ...extra });
    try {
      assert.equal((await call('GET', '/setup/status', undefined, remote)).data.needsKey, true);
      assert.equal((await call('GET', '/setup/status')).data.needsKey, false);
      assert.equal((await call('POST', '/setup', { supervisorCode: 'attacker1' }, remote)).status, 403);
      assert.equal((await call('POST', '/setup', { supervisorCode: 'attacker1', setupKey: 'wrong' }, remote)).status, 403);
      const key = srv.log().match(/needs this key: (\S+)/)[1];
      assert.equal((await call('POST', '/setup', { supervisorCode: 'rightful1', setupKey: key }, remote)).status, 200);
      assert.equal((await call('POST', '/login', { role: 'supervisor', code: 'rightful1' })).status, 200);
    } finally {
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('X09 a new supervisor code needs at least 6 characters', async () => {
    const dir = tmp();
    const srv = await startServer(dir);
    try {
      assert.equal((await raw(srv.port, { method: 'POST', path: '/api/setup', body: { supervisorCode: '12345' } })).status, 400);
      assert.equal((await raw(srv.port, { method: 'POST', path: '/api/setup', body: { supervisorCode: '123456' } })).status, 200);
    } finally {
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Logins', () => {
  test('X10 wrong supervisor codes are limited per device and recorded', async () => {
    const e = await prepared({ LOGIN_MAX_TRIES: '3', LOGIN_BLOCK_MS: '400' });
    const login = (code, from) => e.api('POST', '/login', { role: 'supervisor', code }, undefined, from ? { from } : {});
    try {
      for (let i = 0; i < 3; i++) assert.equal((await login('wrong' + i)).status, 401);
      assert.equal((await login(CODE)).status, 429, 'even the right code waits');
      if (process.platform === 'linux') assert.equal((await login(CODE, '127.0.0.2')).status, 200, 'another device is not blocked');
      const text = (await e.api('GET', '/history', undefined, e.sup)).data.map((x) => x.text).join('\n');
      assert.match(text, /حظر مؤقت للجهاز 127\.0\.0\.1 بعد رموز مشرف/);
      await new Promise((r) => setTimeout(r, 450));
      assert.equal((await login(CODE)).status, 200);
    } finally { await e.done(); }
  });

  test('X11 wrong team codes from many addresses share one limit', async () => {
    const e = await prepared({ LOGIN_MAX_TRIES: '2', LOGIN_GLOBAL_MAX: '4', LOGIN_BLOCK_MS: '60000' });
    try {
      if (process.platform !== 'linux') return;
      const hits = [];
      for (let i = 2; i < 8; i++) hits.push((await e.api('POST', '/login', { role: 'team', code: 'nope' }, undefined, { from: `127.0.1.${i}` })).status);
      assert.deepEqual(hits, [401, 401, 401, 401, 429, 429]);
    } finally { await e.done(); }
  });

  test('X11b a team entry without a code can never be logged into', () => {
    const { findTeamByCode } = require('../lib/auth');
    const teams = [{ id: 1, name: 'بلا رمز' }, { id: 2, name: 'فارغ', code: '' }, { id: 3, name: 'عادي', code: '12345' }];
    for (const typed of ['undefined', 'null', '']) assert.equal(findTeamByCode(teams, typed), null, typed);
    assert.equal(findTeamByCode(teams, '12345').id, 3);
  });

  test('X12 logging out ends the login on the server', async () => {
    const e = await prepared();
    try {
      const t = (await e.api('POST', '/login', { role: 'supervisor', code: CODE })).data.token;
      assert.equal((await e.api('POST', '/logout', undefined, t)).status, 200);
      assert.equal((await e.api('GET', '/admin/state', undefined, t)).status, 401);
    } finally { await e.done(); }
  });

  test('X13 changing the supervisor code ends the other supervisor logins', async () => {
    const e = await prepared();
    try {
      const other = (await e.api('POST', '/login', { role: 'supervisor', code: CODE })).data.token;
      assert.equal((await e.api('PUT', '/settings', { supervisorCode: 'newcode1', currentCode: CODE }, e.sup)).status, 200);
      assert.equal((await e.api('GET', '/admin/state', undefined, other)).status, 401, 'other login ended');
      assert.equal((await e.api('GET', '/admin/state', undefined, e.sup)).status, 200, 'this login stays');
      assert.equal((await e.api('GET', '/team/state', undefined, e.team1)).status, 200, 'teams stay');
    } finally { await e.done(); }
  });

  test('X14 a login expires and then frees its team', async () => {
    const dir = tmp();
    const srv = await startServer(dir, { SESSION_TTL_HOURS: '0.0002' }); // 0.72 s
    const api = (method, p, body, token) => raw(srv.port, { method, path: '/api' + p, body, token });
    try {
      await api('POST', '/setup', { supervisorCode: CODE });
      const sup = (await api('POST', '/login', { role: 'supervisor', code: CODE })).data.token;
      const team = (await api('POST', '/teams', undefined, sup)).data;
      const t = (await api('POST', '/login', { role: 'team', code: team.code })).data.token;
      assert.equal((await api('POST', '/login', { role: 'team', code: team.code })).status, 409);
      await new Promise((r) => setTimeout(r, 800));
      assert.equal((await api('GET', '/team/state', undefined, t)).status, 401);
      assert.equal((await api('POST', '/login', { role: 'team', code: team.code })).status, 200);
    } finally {
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Integrity of the count', () => {
  let e;
  before(async () => { e = await prepared(); });
  after(() => e.done());
  const round = async (id) => (await e.state()).rounds.find((r) => r.id === id);
  const close = (id) => e.api('PATCH', `/rounds/${id}`, { status: 'closed' }, e.sup);
  const remove = async (id) => { await close(id); await e.api('DELETE', `/rounds/${id}`, undefined, e.sup); };

  test('X15 a paper sent twice after a lost answer is counted once', async () => {
    const id = await e.openRound();
    const paper = { roundId: id, choices: [1], clientId: 'paper-0001' };
    const first = await e.api('POST', '/ballots', paper, e.team1);
    const again = await e.api('POST', '/ballots', paper, e.team1);
    assert.equal(again.status, 200);
    assert.equal(again.data.id, first.data.id);
    assert.equal((await round(id)).results.valid, 1);
    // The same id from another team is that team's own paper.
    await e.api('POST', '/ballots', paper, e.team2);
    assert.equal((await round(id)).results.valid, 2);
    // Two real papers with the same names are two papers.
    await e.api('POST', '/ballots', { ...paper, clientId: 'paper-0002' }, e.team1);
    assert.equal((await round(id)).results.valid, 3);
    // A late retry after the round closed is still answered as saved.
    await close(id);
    assert.equal((await e.api('POST', '/ballots', paper, e.team1)).status, 200);
    assert.equal((await round(id)).results.valid, 3);
    await remove(id);
  });

  test('X16 a paper deleted by the supervisor does not come back through a retry', async () => {
    const id = await e.openRound();
    const paper = { roundId: id, choices: [2], clientId: 'paper-0003' };
    const { data } = await e.api('POST', '/ballots', paper, e.team1);
    await e.api('DELETE', `/ballots/${data.id}`, undefined, e.sup);
    assert.equal((await e.api('POST', '/ballots', paper, e.team1)).status, 409);
    assert.equal((await round(id)).results.valid, 0);
    assert.equal((await e.api('POST', '/ballots', { ...paper, clientId: 'bad id!' }, e.team1)).status, 400);
    await remove(id);
  });

  test('X17 a refused request changes nothing', async () => {
    const before = await e.state();
    const log = (await e.api('GET', '/history', undefined, e.sup)).data.length;
    assert.equal((await e.api('PUT', '/settings', { expected: 999, present: -1 }, e.sup)).status, 400);
    assert.equal((await e.api('PATCH', '/people/3', { isMember: false, name: '   ' }, e.sup)).status, 400);
    const r = (await e.api('POST', '/rounds', LIST, e.sup)).data;
    assert.equal((await e.api('PATCH', `/rounds/${r.id}`, { status: 'open', void: -1 }, e.sup)).status, 400);
    const after = await e.state();
    assert.equal(after.settings.expected, before.settings.expected);
    assert.equal(after.people.find((p) => p.id === 3).isMember, true);
    assert.equal(after.rounds.find((x) => x.id === r.id).status, 'draft');
    assert.equal((await e.api('GET', '/history', undefined, e.sup)).data.length, log + 1, 'only the round creation was recorded');
    await e.api('DELETE', `/rounds/${r.id}`, undefined, e.sup);
  });

  test('X18 results are published only after closing; reopening hides them', async () => {
    const id = await e.openRound();
    await e.api('POST', '/ballots', { roundId: id, choices: [1] }, e.team1);
    assert.equal((await e.api('PATCH', `/rounds/${id}`, { published: true }, e.sup)).status, 400);
    assert.deepEqual((await e.api('GET', '/public')).data.rounds, []);
    await close(id);
    assert.equal((await e.api('PATCH', `/rounds/${id}`, { published: true }, e.sup)).status, 200);
    assert.equal((await e.api('GET', '/public')).data.rounds.length, 1);
    await e.api('PATCH', `/rounds/${id}`, { status: 'open' }, e.sup);
    assert.deepEqual((await e.api('GET', '/public')).data.rounds, [], 'partial counts never reach the public screen');
    await remove(id);
    // Same when an empty closed round goes back to "not opened".
    const empty = await e.openRound();
    await close(empty);
    await e.api('PATCH', `/rounds/${empty}`, { published: true }, e.sup);
    await e.api('PATCH', `/rounds/${empty}`, { status: 'draft' }, e.sup);
    assert.deepEqual((await e.api('GET', '/public')).data.rounds, []);
    await e.api('DELETE', `/rounds/${empty}`, undefined, e.sup);
  });

  test('X19 a closed round only changes through a recorded reopening', async () => {
    const id = await e.openRound();
    const { data } = await e.api('POST', '/ballots', { roundId: id, choices: [1] }, e.team1);
    await close(id);
    assert.equal((await e.api('DELETE', `/ballots/${data.id}`, undefined, e.sup)).status, 409);
    assert.equal((await e.api('PATCH', `/rounds/${id}`, { status: 'draft' }, e.sup)).status, 400);
    assert.equal((await round(id)).results.valid, 1);
    await e.api('PATCH', `/rounds/${id}`, { status: 'open' }, e.sup);
    assert.equal((await e.api('DELETE', `/ballots/${data.id}`, undefined, e.sup)).status, 200);
    await remove(id);
  });

  test('X19b a round cannot open with candidates no longer retained', async () => {
    const nom = await e.openRound({ kind: 'nomination', title: 'ترشيح', mode: 'open', min: 1, max: 3, seats: 2, threshold: 'none' });
    for (const choices of [[1, 2], [1, 2], [3]]) await e.api('POST', '/ballots', { roundId: nom, choices }, e.team1);
    await close(nom);
    const pres = (await e.api('POST', '/rounds', { kind: 'president', title: 'تصويت', mode: 'list', candidates: [1, 2], min: 1, max: 1, seats: 1, threshold: 'absolute' }, e.sup)).data;
    assert.equal(pres.candidates.length, 2);
    // The nomination is reopened and now retains 1 and 3 instead.
    await e.api('PATCH', `/rounds/${nom}`, { status: 'open' }, e.sup);
    const last = (await e.api('GET', `/rounds/${nom}/ballots`, undefined, e.sup)).data.find((b) => b.choices.includes(2));
    await e.api('DELETE', `/ballots/${last.id}`, undefined, e.sup);
    const second = (await e.api('GET', `/rounds/${nom}/ballots`, undefined, e.sup)).data.find((b) => b.choices.includes(2));
    await e.api('DELETE', `/ballots/${second.id}`, undefined, e.sup);
    for (const choices of [[1, 3], [1, 3]]) await e.api('POST', '/ballots', { roundId: nom, choices }, e.team1);
    await close(nom);
    const refused = await e.api('PATCH', `/rounds/${pres.id}`, { status: 'open' }, e.sup);
    assert.equal(refused.status, 400);
    assert.match(refused.data.error, /لم يعودوا من المحتفظ بهم/);
    await e.api('DELETE', `/rounds/${pres.id}`, undefined, e.sup);
    await e.api('DELETE', `/rounds/${nom}`, undefined, e.sup);
  });

  test('X20 a later member change that alters a closed result is flagged', async () => {
    const id = await e.openRound({ kind: 'custom', title: 'حرة', mode: 'open', min: 1, max: 3, seats: 1, threshold: 'none' });
    await e.api('POST', '/ballots', { roundId: id, choices: [1] }, e.team1);
    await close(id);
    const changed = await e.api('PATCH', '/people/1', { isMember: false }, e.sup);
    assert.deepEqual(changed.data.changedRounds, ['حرة']);
    const text = (await e.api('GET', '/history', undefined, e.sup)).data.map((x) => x.text).join('\n');
    assert.match(text, /تنبيه: تغيرت نتيجة جولة مغلقة: حرة/);
    const back = await e.api('PATCH', '/people/1', { isMember: true }, e.sup);
    assert.deepEqual(back.data.changedRounds, ['حرة']);
    await remove(id);
  });

  test('X21 a name cannot look identical and still count as someone else', async () => {
    for (const twin of ['أحمد\u200B العلوي', '\u202Eأحمد العلوي', 'أحمد العلوي\u00AD', 'احمد\u2060 العلوي']) {
      assert.equal((await e.api('POST', '/people', { name: twin }, e.team1)).data.id, 1, JSON.stringify(twin));
    }
    const made = (await e.api('POST', '/people', { name: 'علی کریم' }, e.sup)).data;
    assert.equal((await e.api('POST', '/people', { name: 'علي كريم' }, e.team1)).data.id, made.id, 'Persian ya and kaf');
    const clean = (await e.api('POST', '/people', { name: 'اسم\u202E جديد\u200F' }, e.sup)).data;
    assert.equal(clean.name, 'اسم جديد');
  });

  test('X21b an oversized name refuses the whole list and adds nothing', async () => {
    const before = (await e.state()).people.length;
    const r = await e.api('POST', '/people/import', { text: `اسم صالح\n${'ا'.repeat(81)}` }, e.sup);
    assert.equal(r.status, 400);
    assert.match(r.data.error, /لم تتم إضافة أي اسم/);
    assert.equal((await e.state()).people.length, before);
  });

  test('X22 deleting a round with papers keeps a copy of the data first', async () => {
    const id = await e.openRound();
    await e.api('POST', '/ballots', { roundId: id, choices: [1] }, e.team1);
    await remove(id);
    const copies = fs.readdirSync(e.dir).filter((f) => f.startsWith('vote.before-delete-'));
    const kept = copies.some((f) => JSON.parse(fs.readFileSync(path.join(e.dir, f), 'utf8')).rounds.some((r) => r.id === id));
    assert.ok(kept, 'a copy holds the deleted round');
  });
});

describe('Saved data', () => {
  test('X23 no login token or readable permission on disk', async () => {
    const e = await prepared();
    try {
      const text = fs.readFileSync(path.join(e.dir, 'vote.json'), 'utf8');
      for (const t of [e.sup, e.team1, e.team2]) assert.ok(!text.includes(t), 'token in file');
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(path.join(e.dir, 'vote.json')).mode & 0o777, 0o600);
        assert.equal(fs.statSync(e.dir).mode & 0o777, 0o700);
      }
      assert.ok(!fs.existsSync(path.join(e.dir, 'vote.json.tmp')));
    } finally { await e.done(); }
  });

  test('X24 logins survive the upgrade of saved tokens', async () => {
    const dir = tmp();
    let srv = await startServer(dir);
    const call = (method, p, body, token) => raw(srv.port, { method, path: '/api' + p, body, token });
    try {
      await call('POST', '/setup', { supervisorCode: CODE });
      await srv.stop();
      const file = path.join(dir, 'vote.json');
      const db = JSON.parse(fs.readFileSync(file, 'utf8'));
      db.sessions = { 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6': { role: 'supervisor', team: 'المشرف' } };
      delete db.version;
      fs.writeFileSync(file, JSON.stringify(db));
      srv = await startServer(dir);
      assert.equal((await call('GET', '/admin/state', undefined, 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6')).status, 200);
      assert.ok(!fs.readFileSync(file, 'utf8').includes('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6'));
    } finally {
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('X25 a damaged data file stops the start and is left untouched', async () => {
    const dir = tmp();
    const file = path.join(dir, 'vote.json');
    fs.writeFileSync(file, '{"settings": {"expected": 170');
    await assert.rejects(startServer(dir), /damaged/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"settings": {"expected": 170');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('X26 restarting without a change adds no backup copy', async () => {
    const e = await prepared();
    const count = () => fs.readdirSync(e.dir).filter((f) => f.startsWith('vote.backup-')).length;
    let srv = e.srv;
    try {
      await srv.stop();
      srv = await startServer(e.dir);
      const n = count();
      assert.equal(n, 1);
      await srv.stop();
      srv = await startServer(e.dir);
      assert.equal(count(), n);
    } finally {
      await srv.stop();
      fs.rmSync(e.dir, { recursive: true, force: true });
    }
  });

  test('X27 changes made to the file outside the app are detected', async () => {
    const e = await prepared();
    let srv = e.srv;
    const api = (method, p, body, token) => raw(srv.port, { method, path: '/api' + p, body, token });
    try {
      const id = await e.openRound();
      await e.api('POST', '/ballots', { roundId: id, choices: [1] }, e.team1);
      await e.api('PATCH', `/rounds/${id}`, { status: 'closed' }, e.sup);
      let report = (await api('GET', '/audit', undefined, e.sup)).data;
      assert.equal(report.history.ok, true);
      assert.deepEqual(report.rounds.map((r) => r.ok), [true]);

      await srv.stop();
      const file = path.join(e.dir, 'vote.json');
      const db = JSON.parse(fs.readFileSync(file, 'utf8'));
      db.ballots[0].choices = [2];
      db.log[1].text = 'سطر مزور';
      fs.writeFileSync(file, JSON.stringify(db));
      srv = await startServer(e.dir);
      report = (await api('GET', '/audit', undefined, e.sup)).data;
      assert.equal(report.history.ok, false);
      assert.equal(report.history.brokenAt, 1);
      assert.deepEqual(report.rounds.map((r) => r.ok), [false]);
      assert.match(srv.log(), /history was altered/);
    } finally {
      await srv.stop();
      fs.rmSync(e.dir, { recursive: true, force: true });
    }
  });

  test('X27b a merge does not hide a change made outside the app', async () => {
    const e = await prepared();
    let srv = e.srv;
    const api = (method, p, body, token) => raw(srv.port, { method, path: '/api' + p, body, token });
    try {
      const id = await e.openRound({ kind: 'custom', title: 'حرة', mode: 'open', min: 1, max: 3, seats: 3, threshold: 'none' });
      const z = (await e.api('POST', '/people', { name: 'كتابة ثانية' }, e.sup)).data;
      await e.api('POST', '/ballots', { roundId: id, choices: [2] }, e.team1);
      await e.api('PATCH', `/rounds/${id}`, { status: 'closed' }, e.sup);
      await srv.stop();
      const file = path.join(e.dir, 'vote.json');
      const db = JSON.parse(fs.readFileSync(file, 'utf8'));
      db.ballots[0].choices = [3];
      fs.writeFileSync(file, JSON.stringify(db));
      srv = await startServer(e.dir);
      await api('POST', '/people/merge', { from: z.id, to: 1 }, e.sup);
      assert.deepEqual((await api('GET', '/audit', undefined, e.sup)).data.rounds.map((r) => r.ok), [false]);
    } finally {
      await srv.stop();
      fs.rmSync(e.dir, { recursive: true, force: true });
    }
  });

  test('X28 a merge keeps closed rounds verifiable', async () => {
    const e = await prepared();
    try {
      const id = await e.openRound({ kind: 'custom', title: 'حرة', mode: 'open', min: 1, max: 3, seats: 3, threshold: 'none' });
      const z = (await e.api('POST', '/people', { name: 'كتابة ثانية' }, e.sup)).data;
      await e.api('POST', '/ballots', { roundId: id, choices: [z.id] }, e.team1);
      await e.api('PATCH', `/rounds/${id}`, { status: 'closed' }, e.sup);
      await e.api('POST', '/people/merge', { from: z.id, to: 1 }, e.sup);
      const report = (await e.api('GET', '/audit', undefined, e.sup)).data;
      assert.deepEqual(report.rounds.map((r) => r.ok), [true]);
      assert.equal(report.history.ok, true);
    } finally { await e.done(); }
  });
});

describe('Event safeguards', () => {
  const until = async (fn, ms = 4000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  };

  test('X31 a second copy follows every change and a failure never stops the count', async () => {
    const mirror = tmp();
    const e = await prepared({ BACKUP_DIR: mirror });
    const file = path.join(mirror, 'vote.mirror.json');
    const copied = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
    try {
      const id = await e.openRound();
      await e.api('POST', '/ballots', { roundId: id, choices: [1] }, e.team1);
      assert.ok(await until(() => copied()?.ballots.length === 1), 'paper reached the second copy');
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal((await e.state()).mirror.enabled, true);
      assert.ok(await until(async () => (await e.state()).mirror.ok === true));

      // The key is pulled out in the middle of the count.
      fs.rmSync(mirror, { recursive: true, force: true });
      const r = await e.api('POST', '/ballots', { roundId: id, choices: [2] }, e.team1);
      assert.equal(r.status, 200, 'the paper is still saved');
      assert.ok(await until(async () => (await e.state()).mirror.ok === false), 'the supervisor is told');
      assert.ok(!fs.existsSync(mirror), 'a missing key is not replaced by a local folder');

      // It is plugged back in.
      fs.mkdirSync(mirror);
      assert.ok(await until(() => copied()?.ballots.length === 2, 9000), 'caught up by itself');
    } finally {
      await e.done();
      fs.rmSync(mirror, { recursive: true, force: true });
    }
  });

  test('X32 a key holding an earlier run keeps that copy', async () => {
    const mirror = tmp();
    fs.writeFileSync(path.join(mirror, 'vote.mirror.json'), '{"earlier":true}');
    const e = await prepared({ BACKUP_DIR: mirror });
    try {
      const kept = fs.readdirSync(mirror).find((f) => /^vote\.mirror-\d+\.json$/.test(f));
      assert.ok(kept, 'earlier copy renamed');
      assert.equal(fs.readFileSync(path.join(mirror, kept), 'utf8'), '{"earlier":true}');
    } finally {
      await e.done();
      fs.rmSync(mirror, { recursive: true, force: true });
    }
  });

  test('X33 the start warns about a certificate that will not work on the day', (t) => {
    const dir = tmp();
    try {
      try {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=t', '-addext', 'subjectAltName=IP:192.168.1.10',
          '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
      } catch { return t.skip('openssl not available'); }
      const pem = fs.readFileSync(path.join(dir, 'c.pem'));
      assert.deepEqual(certificateWarnings(pem, ['192.168.1.10']), []);
      assert.match(certificateWarnings(pem, ['192.168.1.10', '10.0.0.7']).join(), /does not cover 10\.0\.0\.7/);
      assert.match(certificateWarnings(pem, [], Date.now() + 20 * 86400000).join(), /expires in \d+ days/);
      assert.match(certificateWarnings(pem, [], Date.now() + 40 * 86400000).join(), /has expired/);
      assert.match(certificateWarnings('not a certificate', []).join(), /cannot be read/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Slow clients', () => {
  // Sends a request one byte at a time and reports when the server hangs up.
  const drip = (connect, readyEvent, limitMs) => new Promise((resolve) => {
    const started = Date.now();
    const sock = connect();
    sock.on('error', () => {});
    sock.once(readyEvent, () => {
      sock.write('GET / HTTP/1.1\r\nHost: x\r\nX-Slow: ');
      const timer = setInterval(() => { if (!sock.destroyed) sock.write('a'); }, 60);
      const stop = setTimeout(() => { clearInterval(timer); sock.destroy(); resolve(null); }, limitMs);
      sock.once('close', () => { clearInterval(timer); clearTimeout(stop); resolve(Date.now() - started); });
    });
  });

  test('X34 a request dripped byte by byte cannot hold a connection (HTTP)', async () => {
    const dir = tmp();
    const srv = await startServer(dir, { REQUEST_DEADLINE_MS: '500' });
    try {
      const closed = await drip(() => net.connect(srv.port, '127.0.0.1'), 'connect', 3000);
      assert.ok(closed !== null && closed < 1500, `closed after ${closed} ms`);
      assert.equal((await raw(srv.port, { path: '/api/public' })).status, 200);
    } finally {
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('X35 a request dripped byte by byte cannot hold a connection (HTTPS)', async (t) => {
    const dir = tmp();
    const certs = path.join(dir, 'certs');
    fs.mkdirSync(certs);
    try {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
        '-keyout', path.join(certs, 'key.pem'), '-out', path.join(certs, 'cert.pem')], { stdio: 'ignore' });
    } catch {
      fs.rmSync(dir, { recursive: true, force: true });
      return t.skip('openssl not available');
    }
    const srv = await startServer(dir, { REQUEST_DEADLINE_MS: '500', CERT_DIR: certs });
    try {
      const closed = await drip(() => tls.connect({ port: srv.port, host: '127.0.0.1', rejectUnauthorized: false }), 'secureConnect', 3000);
      assert.ok(closed !== null && closed < 1500, `closed after ${closed} ms`);
      const plain = await drip(() => net.connect(srv.port, '127.0.0.1'), 'connect', 3000);
      assert.ok(plain !== null && plain < 1500, `plain connection closed after ${plain} ms`);
    } finally {
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('X36 a normal device polling on one connection is not disturbed', async () => {
    const dir = tmp();
    const srv = await startServer(dir, { REQUEST_DEADLINE_MS: '500' });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const get = () => new Promise((resolve, reject) => {
      http.get({ agent, host: '127.0.0.1', port: srv.port, path: '/api/public' }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
    });
    try {
      for (let i = 0; i < 12; i++) {
        assert.equal(await get(), 200, `poll ${i}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      agent.destroy();
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Browser and server agree', () => {
  test('X29 name matching is identical on both sides', () => {
    const ctx = vm.createContext({ console });
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/common.js'), 'utf8'), ctx);
    const browserNorm = vm.runInContext('norm', ctx);
    const samples = ['أحمد العلوي', 'إبراهيم', 'آمنة', 'فاطمة', 'موسى', 'مؤمن', 'هيئة', 'مُحَمَّد', 'علی', 'کریم', 'أحمد\u200B', '\u202Eاسم', 'ـــاسم', ' a  B ', 'اسم ١٢', 'x\u00ADy'];
    for (const s of samples) assert.equal(browserNorm(s), results.norm(s), JSON.stringify(s));
  });

  test('X30 the source holds no hidden direction characters', () => {
    const dirs = ['lib', 'public'];
    const hidden = /[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u00AD\uFEFF]/;
    for (const dir of dirs) {
      for (const f of fs.readdirSync(path.join(ROOT, dir))) {
        assert.doesNotMatch(fs.readFileSync(path.join(ROOT, dir, f), 'utf8'), hidden, `${dir}/${f}`);
      }
    }
  });
});
