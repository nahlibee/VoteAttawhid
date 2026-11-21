'use strict';
SHOW_OFFLINE = false;
let last = '';
async function load() {
  try {
    const data = await api('GET', '/public');
    const key = JSON.stringify(data);
    if (key === last) return;
    last = key;
    $('#app').replaceChildren(...(data.rounds.length
      ? data.rounds.map((r) => h('section', { class: 'card' }, h('h2', {}, r.title), resultsView(r, r.results)))
      : [h('div', { class: 'card' }, h('h2', {}, 'لم تعلن أي نتيجة بعد'),
          h('p', { class: 'muted' }, 'ستظهر النتائج هنا تلقائيا عندما ينشرها المشرف على عملية الفرز.'))]));
  } catch (e) { /* keep the last results on screen if the connection drops */ }
}
load();
setInterval(load, 4000);
