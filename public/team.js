'use strict';
TOKEN_KEY = 'tok_team';
const app = $('#app');
let state = null;      // last server state
let roundId = null;    // round being entered
let picks = [];        // ids chosen for the ballot in progress
let dups = new Set();  // ids written more than once on this paper: not counted
let outside = 0;       // names on the paper that are not candidates: not counted
let picker = null;
let saving = false;
let paperId = null;    // identifies this paper, so sending it again cannot count it twice
let paperSent = '';    // what was sent under that id

const byId = (id) => state.people.find((p) => p.id === id);
const current = () => state.rounds.find((r) => r.id === roundId);

function showLogin() {
  $('#logout').hidden = true;
  $('#who').textContent = '';
  const code = h('input', { type: 'password', autocomplete: 'off', inputmode: 'numeric', 'aria-label': 'رمز الفريق' });
  const form = h('form', { class: 'card login', onsubmit: async (e) => {
    e.preventDefault();
    try {
      const s = await api('POST', '/login', { role: 'team', code: code.value });
      setToken(s.token);
      refresh(true);
    } catch (err) { toast(err.message, 'err'); }
  } },
    h('h2', {}, 'دخول فريق الفرز'),
    h('div', { class: 'field' }, h('label', {}, 'رمز فريقك (يسلمه لك المشرف)'), code),
    h('button', { class: 'primary big' }, 'دخول'));
  app.replaceChildren(form);
  code.focus();
}

let refreshSeq = 0;
async function refresh(full) {
  if (!getToken()) return showLogin();
  const seq = ++refreshSeq;
  try {
    const next = await api('GET', '/team/state');
    // A slow answer overtaken by a newer one is ignored: it could wipe a paper in progress.
    if (seq !== refreshSeq) return;
    const prevRounds = state && JSON.stringify(state.rounds);
    const prevIds = state ? new Set(state.rounds.map((r) => r.id)) : null;
    state = next;
    // Tell a team busy on one round that another one has just opened.
    const opened = prevIds ? state.rounds.filter((r) => !prevIds.has(r.id) && r.id !== roundId) : [];
    if (opened.length && current()) toast(`جولة جديدة مفتوحة: ${opened.map((r) => r.title).join(' ، ')}. للانتقال إليها اضغط «تغيير الجولة».`, 'err');
    $('#who').textContent = state.team;
    $('#logout').hidden = false;
    if (!current()) {
      // The round being entered was closed: say so if a paper was in progress.
      if (roundId && (picks.length || outside)) toast('أغلق المشرف الجولة التي كنت تدخلها: الورقة الجارية لم تحفظ.', 'err');
      roundId = state.rounds.length === 1 ? state.rounds[0].id : null;
      clearPaper();
      full = true;
    }
    if (full || prevRounds !== JSON.stringify(state.rounds)) render(); else renderSide();
  } catch (err) {
    if (err.status === 401 && seq === refreshSeq) { setToken(null); state = null; showLogin(); }
  }
}

function render() {
  const r = current();
  if (!state.rounds.length) {
    app.replaceChildren(h('div', { class: 'card' }, h('h2', {}, 'لا توجد جولة مفتوحة حاليا'),
      h('p', { class: 'muted' }, 'انتظروا حتى يفتح المشرف جولة التصويت. هذه الصفحة تتحدث تلقائيا.')));
    return;
  }
  if (!r) {
    app.replaceChildren(h('div', { class: 'card' }, h('h2', {}, 'اختر الجولة'),
      state.rounds.map((x) => h('p', {}, h('button', { class: 'big', onclick: () => { roundId = x.id; clearPaper(); render(); } }, x.title)))));
    return;
  }
  const rule = r.min === r.max ? `${r.min} بالضبط` : `من ${r.min} إلى ${r.max}`;
  const entry = h('div', { class: 'card' },
    h('div', { class: 'row' },
      h('h2', { class: 'grow' }, r.title),
      state.rounds.length > 1 && h('button', { class: 'small', onclick: () => { roundId = null; render(); } }, 'تغيير الجولة')),
    h('p', { class: 'muted' }, `عدد الأسماء في كل ورقة: ${rule}. الورقة التي لا تحترم ذلك أو غير الواضحة لا تدخل: ضعها جانبا ليفحصها المشرف.`),
    h('div', { id: 'entry' }),
    h('div', { class: 'row' },
      h('button', { class: 'primary big', id: 'save', onclick: saveBallot }, 'حفظ الورقة (Enter)'),
      h('button', { onclick: () => { clearPaper(); renderEntry(); } }, 'مسح'),
      h('span', { class: 'muted', id: 'hint' })));
  app.replaceChildren(entry, h('div', { class: 'card', id: 'side' }));
  picker = null;
  renderEntry();
  renderSide();
}

const counted = () => picks.filter((id) => !dups.has(id));
const clearPaper = () => { picks = []; dups = new Set(); outside = 0; paperId = null; paperSent = ''; };
const newPaperId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, '0')).join('');
const setOutside = (n) => { outside = Math.max(0, Math.min(20, n)); renderEntry(); };

function renderEntry() {
  const r = current();
  const box = $('#entry');
  if (!r || !box) return;
  if (r.mode === 'list') {
    box.replaceChildren(h('div', { class: 'cands' }, r.candidates.map((id, i) => h('button', {
      class: 'cand' + (dups.has(id) ? ' dup' : picks.includes(id) ? ' on' : ''), onclick: () => toggle(id),
    }, h('kbd', {}, i + 1), byId(id)?.name, dups.has(id) && h('span', { class: 'badge warn' }, 'مكرر: لا يحتسب')))),
    picks.length ? h('div', { class: 'row muted' }, 'اسم مكتوب مرتين في الورقة؟',
      picks.map((id) => h('button', { class: 'small' + (dups.has(id) ? ' primary' : ''), onclick: () => markDup(id) },
        `${dups.has(id) ? '✓ ' : ''}${byId(id)?.name} مكرر`))) : '',
    h('div', { class: 'row muted' }, 'اسم في الورقة ليس من المرشحين؟',
      h('button', { class: 'small', onclick: () => setOutside(outside + 1) }, '＋ اسم خارج اللائحة (0)'),
      outside > 0 && h('span', { class: 'badge warn' }, `لا تحتسب: ${outside}`),
      outside > 0 && h('button', { class: 'small', onclick: () => setOutside(outside - 1) }, '−')),
    h('p', { class: 'muted' }, 'اضغط على رقم المرشح في لوحة المفاتيح لاختياره، ثم Enter لحفظ الورقة.'));
  } else {
    if (!picker) {
      picker = namePicker({
        people: () => state.people,
        exclude: () => dups,
        onPick: (p) => addPick(p.id),
        onCreate: async (text) => {
          if (!confirm(`الاسم «${text}» غير موجود في اللائحة. هل تريد إضافته؟ لن تحتسب أصواته حتى يصادق عليه المشرف.`)) return picker.focus();
          try {
            const p = await api('POST', '/people', { name: text });
            if (!byId(p.id)) state.people.push(p);
            addPick(p.id);
          } catch (err) { toast(err.message, 'err'); }
        },
        onEmptyEnter: saveBallot,
        onEmptyBackspace: () => { const id = picks.pop(); dups.delete(id); renderEntry(); },
      });
      box.replaceChildren(picker.el, h('div', { class: 'chips', id: 'chips' }));
    }
    $('#chips').replaceChildren(...picks.map((id, i) => {
      const p = byId(id);
      const dup = dups.has(id);
      return h('span', { class: 'chip' + (dup ? ' dup' : p.isMember ? '' : ' nonmember') }, `${i + 1}. ${p.name}`,
        dup ? ' (مكرر: لا يحتسب)' : !p.isMember && (p.pending ? ' (في انتظار مصادقة المشرف)' : ' (غير عضو)'),
        h('button', { title: dup ? 'ليس مكررا' : 'حذف', onclick: () => {
          if (dup) dups.delete(id); else picks = picks.filter((x) => x !== id);
          renderEntry();
        } }, '×'));
    }));
    picker.focus();
  }
  const n = counted().length;
  $('#save').disabled = !(n >= r.min && n <= r.max);
  $('#hint').textContent = `الأسماء المحتسبة: ${n}` + (dups.size ? ` · أسماء مكررة لا تحتسب: ${dups.size}` : '')
    + (outside ? ` · أسماء خارج اللائحة لا تحتسب: ${outside}` : '');
}

function addPick(id) {
  const r = current();
  if (picks.includes(id)) return markDup(id);
  if (counted().length >= r.max) return toast(`الحد الأقصى ${r.max} أسماء. إذا كانت الورقة تضم أكثر فضعها جانبا ليفحصها المشرف.`, 'err');
  picks.push(id);
  renderEntry();
}

// The same name written a second time: it is no longer counted on this paper.
function markDup(id) {
  if (dups.has(id)) dups.delete(id);
  else {
    dups.add(id);
    toast(`«${byId(id)?.name}» مكتوب أكثر من مرة: لا يحتسب في هذه الورقة`, 'err');
  }
  renderEntry();
}

function toggle(id) {
  const r = current();
  if (picks.includes(id)) { picks = picks.filter((x) => x !== id); dups.delete(id); }
  else if (r.max === 1) { picks = [id]; dups = new Set(); }
  else if (counted().length >= r.max) return toast(`الحد الأقصى ${r.max} أسماء. إذا كانت الورقة تضم أكثر فضعها جانبا ليفحصها المشرف.`, 'err');
  else picks.push(id);
  renderEntry();
}

async function saveBallot() {
  const r = current();
  if (!r || saving) return;
  const n = counted().length;
  if (n < r.min) {
    const why = (dups.size || outside ? `بعد حذف الأسماء المكررة أو الخارجة عن اللائحة يبقى ${n}. ` : '')
      + `يجب ${r.min} أسماء على الأقل. ضع الورقة جانبا ليفحصها المشرف`;
    toast(why + (picks.length || outside ? '، ثم اضغط «مسح».' : '.'), 'err');
    return;
  }
  saving = true;
  try {
    // Duplicated names are sent twice, so the server applies the same rule.
    const paper = { roundId: r.id, choices: [...picks, ...dups], ignored: r.mode === 'list' ? outside : 0 };
    const sent = JSON.stringify(paper);
    // Unchanged paper sent again after a failure: same id, so the server counts it once.
    if (sent !== paperSent) { paperId = newPaperId(); paperSent = sent; }
    await api('POST', '/ballots', { ...paper, clientId: paperId });
    clearPaper();
    toast('تم حفظ الورقة ✓');
    await refresh();
    renderEntry();
  } catch (err) {
    if (err.status === 409) { paperId = null; paperSent = ''; }
    toast(err.offline ? 'لم يتأكد حفظ الورقة. عند عودة الاتصال اضغط «حفظ الورقة» مرة أخرى: لن تحتسب مرتين.' : err.message, 'err');
  }
  saving = false;
}

function renderSide() {
  const side = $('#side');
  const r = current();
  if (!side || !r) return;
  const mine = state.recent.filter((b) => b.roundId === r.id);
  side.replaceChildren(
    h('h2', {}, `أوراق ${state.team} في هذه الجولة: ${state.counts[r.id] || 0} صحيحة${state.cancelled[r.id] ? ` · ${state.cancelled[r.id]} ملغاة` : ''}`),
    mine.length ? h('table', {}, h('tbody', {}, mine.map((b) => h('tr', {},
      h('td', {}, b.cancelled ? h('span', { class: 'badge warn' }, 'ورقة ملغاة') : b.choices.map((id) => byId(id)?.name).join(' ، '),
        b.dropped && h('span', { class: 'badge warn' }, `مكرر لا يحتسب: ${b.dropped.map((id) => byId(id)?.name).join(' ، ')}`),
        b.ignored && h('span', { class: 'badge warn' }, `أسماء خارج اللائحة لا تحتسب: ${b.ignored}`),
        b.deleteRequest && h('span', { class: 'badge warn' }, 'في انتظار موافقة المشرف على الحذف'),
        b.deleteRejected && h('span', { class: 'badge warn' }, 'رفض المشرف الحذف'),
        b.short && h('span', { class: 'badge warn' }, 'ملغاة: بقي أقل من الحد بعد رفض اسم')),
      h('td', { style: 'width:100px' }, !b.deleteRequest && !b.deleteRejected && h('button', { class: 'small danger', onclick: async () => {
        if (!confirm('طلب حذف هذه الورقة؟ تبقى محتسبة حتى يوافق المشرف.')) return;
        try { await api('DELETE', '/ballots/' + b.id); toast('تم إرسال طلب الحذف إلى المشرف'); await refresh(); if (picker) picker.focus(); } catch (err) { toast(err.message, 'err'); }
      } }, 'طلب حذف'))))))
      : h('p', { class: 'muted' }, 'آخر الأوراق المدخلة تظهر هنا، ويمكن طلب حذف ورقة أدخلت بالخطأ.'));
}

document.addEventListener('keydown', (e) => {
  const r = state && current();
  if (!r || document.querySelector('dialog[open]')) return;
  if (r.mode === 'list' && e.target.tagName !== 'INPUT') {
    // Accept both Latin and Arabic-Indic digits.
    const n = '123456789'.indexOf(e.key) + 1 || '١٢٣٤٥٦٧٨٩'.indexOf(e.key) + 1;
    if (e.key === '0' || e.key === '٠') { setOutside(outside + 1); e.preventDefault(); }
    else if (n && r.candidates[n - 1]) { toggle(r.candidates[n - 1]); e.preventDefault(); }
    else if (e.key === 'Enter') { e.preventDefault(); saveBallot(); }
  }
});

// Logging out on the server frees the team for another device.
$('#logout').onclick = async () => {
  try { await api('POST', '/logout'); } catch (err) {
    if (err.status !== 401) return toast('تعذر الخروج: تحقق من الاتصال ثم أعد المحاولة.', 'err');
  }
  setToken(null);
  state = null;
  showLogin();
};
refresh(true);
setInterval(() => { if (getToken() && state) refresh(); }, 3000);
