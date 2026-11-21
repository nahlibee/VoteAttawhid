'use strict';
// Random use of the whole API, from a fixed seed so any failure can be replayed.
// After every step: no server error, and the count still adds up.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { computeResults, majority } = require('../lib/results');

const SEED = Number(process.env.FUZZ_SEED) || 20261121;
const STEPS = Number(process.env.FUZZ_STEPS) || 2500;

// Small deterministic random generator (mulberry32).
function rng(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const agent = new http.Agent({ keepAlive: true });
function call(port, method, p, body, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({ agent, host: '127.0.0.1', port, method, path: encodeURI('/api' + p), headers: { 'Content-Type': 'application/json', ...(token ? { 'x-token': token } : {}) } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let data = null;
        try { data = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

// Values chosen to break naive validation.
const WEIRD = [null, true, false, 0, -1, 1.5, 1e21, NaN, '', ' ', 'x', '1', '-1', '٣', [], [1], [[1]], {}, { a: 1 },
  '__proto__', 'constructor', 'a'.repeat(300), '<img src=x onerror=alert(1)>', '‮اسم', '\u0000', 9007199254740993];

test('Z01 random use of the API never breaks the server or the count', async (t) => {
  const random = rng(SEED);
  const int = (n) => Math.floor(random() * n);
  const pick = (list) => list[int(list.length)];
  const weird = () => pick(WEIRD);
  const maybe = (value, odds = 0.12) => (random() < odds ? weird() : value);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vote-fuzz-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, CERT_DIR: path.join(dir, 'none'), LOGIN_MAX_TRIES: '1000000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no start: ' + log)), 8000);
    const on = (d) => { log += d; if (log.includes('Public results')) { clearTimeout(timer); resolve(); } };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
  });
  child.stdout.on('data', (d) => { log += d; });

  const api = (m, p, b, token) => call(port, m, p, b, token);
  const statuses = {};
  try {
    await api('POST', '/setup', { supervisorCode: 'super1' });
    const sup = (await api('POST', '/login', { role: 'supervisor', code: 'super1' })).data.token;
    await api('POST', '/people/import', { text: Array.from({ length: 30 }, (_, i) => `عضو ${'ابتثجحخدذرزسشصضطظعغفقكلمنهوي'[i % 28]}${'ابتثجحخدذرزسشصض'[i % 15]} ${'ن'.repeat(1 + (i % 4))}`).join('\n') }, sup);
    const teams = [];
    for (let i = 0; i < 3; i++) {
      const team = (await api('POST', '/teams', {}, sup)).data;
      teams.push({ ...team, token: (await api('POST', '/login', { role: 'team', code: team.code })).data.token });
    }
    const state = async () => (await api('GET', '/admin/state', undefined, sup)).data;
    let s = await state();
    const personId = () => (random() < 0.9 && s.people.length ? pick(s.people).id : maybe(9999, 0.5));
    const roundId = () => (random() < 0.9 && s.rounds.length ? pick(s.rounds).id : 9999);
    const token = () => (random() < 0.7 ? pick(teams).token : random() < 0.8 ? sup : pick(['bad', '__proto__', undefined]));
    const kinds = ['nomination', 'president', 'runoff', 'bureau', 'bureau2', 'custom', 'nope'];

    const roundBody = () => {
      const open = random() < 0.4;
      const candidates = open ? [] : Array.from({ length: 2 + int(5) }, personId);
      const min = 1 + int(3);
      return {
        title: maybe(`جولة ${int(1000)}`), kind: maybe(pick(kinds)), mode: maybe(open ? 'open' : 'list'),
        candidates: maybe(candidates), min: maybe(min), max: maybe(min + int(3)), seats: maybe(1 + int(5)),
        threshold: maybe(pick(['none', 'absolute', 'present'])),
      };
    };

    const actions = [
      [30, () => {
        const r = random() < 0.85 ? s.rounds.find((x) => x.status === 'open') : null;
        const id = r ? r.id : roundId();
        const ids = r && r.mode === 'list' && r.candidates.length && random() < 0.8 ? r.candidates : null;
        const n = 1 + int(5);
        const choices = Array.from({ length: n }, () => (ids ? pick(ids) : personId()));
        return ['POST', '/ballots', { roundId: maybe(id), choices: maybe(choices), ignored: maybe(int(3)), clientId: random() < 0.5 ? `fuzz-${int(400)}-paper` : undefined }, token()];
      }],
      [6, () => ['POST', '/rounds', roundBody(), sup]],
      [10, () => ['PATCH', `/rounds/${roundId()}`, { status: maybe(pick(['open', 'closed', 'closed', 'draft'])) }, sup]],
      [3, () => ['PATCH', `/rounds/${roundId()}`, { published: maybe(random() < 0.7) }, sup]],
      [3, () => ['PATCH', `/rounds/${roundId()}`, { void: maybe(int(4)) }, sup]],
      [2, () => ['PATCH', `/rounds/${roundId()}`, { config: roundBody() }, sup]],
      [1, () => ['DELETE', `/rounds/${roundId()}`, undefined, sup]],
      [5, () => ['POST', '/people', { name: maybe(`اسم ${int(40)}`), isMember: maybe(random() < 0.3) }, token()]],
      [5, () => ['PATCH', `/people/${personId()}`, random() < 0.7 ? { isMember: maybe(random() < 0.5) } : { name: maybe(`تصحيح ${int(40)}`) }, sup]],
      [2, () => ['POST', '/people/merge', { from: personId(), to: personId() }, sup]],
      [2, () => ['DELETE', `/people/${personId()}`, undefined, sup]],
      [6, () => {
        const b = s.deleteRequests.length && random() < 0.5 ? pick(s.deleteRequests).id : 1 + int(200);
        return ['DELETE', `/ballots/${b}`, undefined, token()];
      }],
      [2, () => ['PATCH', `/ballots/${1 + int(200)}`, {}, sup]],
      [2, () => ['PUT', '/settings', { present: maybe(int(60)), expected: maybe(1 + int(60)) }, sup]],
      [2, () => [pick(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']), pick(['/nope', '/rounds/abc', '/teams/0/code', '/people/-1', '/ballots/1e2', '/\u0000', '/public/x']), weird(), token()]],
    ];
    const total = actions.reduce((a, [w]) => a + w, 0);
    const nextAction = () => {
      let at = random() * total;
      for (const [w, make] of actions) { at -= w; if (at <= 0) return make(); }
      return actions[0][1]();
    };

    for (let step = 0; step < STEPS; step++) {
      const [method, p, body, tok] = nextAction();
      const r = await api(method, p, body, tok);
      statuses[r.status] = (statuses[r.status] || 0) + 1;
      assert.notEqual(r.status, 500, `step ${step} (seed ${SEED}): ${method} ${p} ${JSON.stringify(body)}\n${log.slice(-800)}`);
      if (step % 5 && step !== STEPS - 1) continue;

      s = await state();
      const where = `step ${step} (seed ${SEED})`;
      assert.ok(s.rounds.filter((x) => x.status === 'open').length <= 1, `${where}: two rounds open`);
      const papers = (await Promise.all(s.rounds.map((x) => api('GET', `/rounds/${x.id}/ballots`, undefined, sup)))).map((x) => x.data);
      const seen = new Set();
      s.rounds.forEach((round, i) => {
        const res = round.results;
        assert.equal(res.valid + res.void, res.total, `${where}: totals of ${round.id}`);
        assert.equal(res.voidTeams + res.voidManual, res.void, `${where}: cancelled of ${round.id}`);
        assert.equal(res.valid + res.voidTeams, papers[i].length, `${where}: papers of ${round.id}`);
        const elected = res.rows.filter((x) => x.status === 'elected').length;
        assert.ok(elected <= round.seats, `${where}: more elected than seats in ${round.id}`);
        assert.equal(res.seatsLeft, round.seats - elected, `${where}: seats left in ${round.id}`);
        assert.ok(!(round.published && round.status !== 'closed'), `${where}: published while ${round.status}`);
        assert.equal(!!round.frozen, round.status === 'closed', `${where}: frozen counts of ${round.id}`);
        if (res.threshold !== null) {
          assert.equal(res.threshold, majority(res.thresholdType === 'present' ? res.present : res.expected), `${where}: threshold`);
          for (const row of res.rows) if (row.status === 'elected') assert.ok(row.votes >= res.threshold, `${where}: elected below the majority`);
        }
        // The server's numbers match an independent recount of the papers it lists.
        const again = computeResults(round, papers[i], s.people, round.frozen || { expected: s.settings.expected, present: s.settings.present });
        assert.deepEqual(again.rows.map((x) => [x.id, x.votes, x.status]), res.rows.map((x) => [x.id, x.votes, x.status]), `${where}: recount of ${round.id}`);
        for (const b of papers[i]) {
          assert.ok(!seen.has(b.id), `${where}: paper ${b.id} listed twice`);
          seen.add(b.id);
          assert.equal(new Set(b.choices).size, b.choices.length, `${where}: a name twice on paper ${b.id}`);
          for (const c of b.dropped || []) assert.ok(!b.choices.includes(c), `${where}: a dropped name counted on paper ${b.id}`);
          if (!b.cancelled && round.mode === 'list') for (const c of b.choices) assert.ok(round.candidates.includes(c), `${where}: non-candidate on paper ${b.id}`);
        }
      });
      const audit = (await api('GET', '/audit', undefined, sup)).data;
      assert.equal(audit.history.ok, true, `${where}: history chain broken`);
      assert.ok(audit.rounds.every((x) => x.ok), `${where}: seal broken without tampering`);
    }

    // What is on disk is what the server was serving.
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'vote.json'), 'utf8'));
    s = await state();
    assert.equal(saved.rounds.length, s.rounds.length);
    assert.equal(saved.people.length, s.people.length);
    t.diagnostic(`responses: ${JSON.stringify(statuses)}`);
    assert.ok(statuses[200] > STEPS / 5, 'enough requests were accepted to be meaningful');
  } finally {
    agent.destroy();
    await new Promise((resolve) => { child.on('exit', resolve); child.kill(); });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
