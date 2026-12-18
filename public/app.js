// Dashboard: login/sign-up, slot creation, slot list with links and recordings.
const $ = (id) => document.getElementById(id);
const api = async (url, opts = {}) => {
  const res = await fetch(url, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: res.status });
  return data;
};
const toast = (msg) => {
  const t = document.createElement('div');
  t.className = 'toast'; t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2200);
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtDay = (ms) => new Date(ms).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const fmtSize = (b) => (b > 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.ceil(b / 1e3) + ' KB');
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const toMs = (date, time) => new Date(`${date}T${time}`).getTime(); // interpreted in the browser's time zone
const linkFor = (code) => `${location.origin}/room/${code}`;

// ---------- Auth ----------
let mode = 'login';
function setMode(m) {
  mode = m;
  $('tab-login').classList.toggle('active', m === 'login');
  $('tab-signup').classList.toggle('active', m === 'signup');
  $('name-field').classList.toggle('hidden', m === 'login');
  $('a-name').required = m === 'signup';
  $('a-pass').autocomplete = m === 'login' ? 'current-password' : 'new-password';
  $('auth-submit').textContent = m === 'login' ? 'Log in' : 'Create account';
  $('auth-error').textContent = '';
}
$('tab-login').onclick = () => setMode('login');
$('tab-signup').onclick = () => setMode('signup');
$('auth-form').onsubmit = async (e) => {
  e.preventDefault();
  $('auth-error').textContent = '';
  try {
    const body = { name: $('a-name').value, email: $('a-email').value, password: $('a-pass').value };
    const { user } = await api(mode === 'login' ? '/api/login' : '/api/signup', { method: 'POST', body });
    showDashboard(user);
  } catch (err) {
    $('auth-error').textContent = err.message;
  }
};
$('logout').onclick = async () => {
  await api('/api/logout', { method: 'POST' });
  location.reload();
};

// ---------- Slot creation ----------
function daySlots() {
  const date = $('d-date').value, first = $('d-first').value;
  const count = +$('d-count').value, len = +$('d-len').value, gap = +$('d-gap').value;
  if (!date || !first || !count || !len) return [];
  const base = toMs(date, first);
  const title = $('d-title').value.trim() || 'Meeting';
  return Array.from({ length: Math.min(count, 48) }, (_, i) => {
    const start = base + i * (len + gap) * 60000;
    return { title: count > 1 ? `${title} ${i + 1}` : title, start_at: start, end_at: start + len * 60000 };
  });
}
function renderPreview() {
  const s = daySlots();
  $('d-preview').textContent = s.length ? s.map((x) => `${fmtTime(x.start_at)}–${fmtTime(x.end_at)}`).join(' · ') : '';
}
['d-date', 'd-first', 'd-count', 'd-len', 'd-gap', 'd-title'].forEach((id) => $(id).addEventListener('input', renderPreview));

$('day-form').onsubmit = async (e) => {
  e.preventDefault();
  $('day-error').textContent = '';
  try {
    const slots = daySlots().filter((s) => s.end_at > Date.now());
    if (!slots.length) throw new Error('All of those slots are already in the past.');
    const r = await api('/api/slots', { method: 'POST', body: { slots } });
    toast(`Created ${r.slots.length} slot${r.slots.length > 1 ? 's' : ''}, each with its own link.`);
    loadSlots();
  } catch (err) {
    $('day-error').textContent = err.message;
  }
};
$('one-form').onsubmit = async (e) => {
  e.preventDefault();
  $('one-error').textContent = '';
  const date = $('o-date').value;
  let start = toMs(date, $('o-start').value), end = toMs(date, $('o-end').value);
  if (end <= start) end += 24 * 3600 * 1000; // e.g. 23:30 → 00:15 next day
  try {
    await api('/api/slots', { method: 'POST', body: { title: $('o-title').value, start_at: start, end_at: end } });
    toast('Slot added.');
    loadSlots();
  } catch (err) {
    $('one-error').textContent = err.message;
  }
};

// ---------- Slot list ----------
let slots = [];
async function loadSlots() {
  try {
    slots = (await api('/api/slots')).slots;
    renderSlots();
  } catch (err) {
    if (err.status === 401) location.reload();
  }
}
function statusOf(s) {
  const now = Date.now();
  return now < s.start_at ? 'upcoming' : now < s.end_at ? 'live' : 'ended';
}
function renderSlots() {
  const showPast = $('show-past').checked;
  const list = slots.filter((s) => showPast || statusOf(s) !== 'ended' || s.recordings.length && Date.now() - s.end_at < 24 * 3600e3);
  const el = $('slot-list');
  if (!list.length) {
    el.innerHTML = `<div class="empty">No ${showPast ? '' : 'upcoming '}meetings yet. Create a day of slots above.</div>`;
    return;
  }
  const byDay = new Map();
  for (const s of list) {
    const k = localDate(new Date(s.start_at));
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(s);
  }
  el.innerHTML = [...byDay.values()].map((day) => `
    <div class="day">
      <h2>${esc(fmtDay(day[0].start_at))}</h2>
      ${day.map((s) => {
        const st = statusOf(s);
        return `
        <div class="slot" data-id="${s.id}">
          <div class="time">${fmtTime(s.start_at)} – ${fmtTime(s.end_at)}</div>
          <div>
            <div class="title">${esc(s.title)}<span class="badge ${st}">${st}</span></div>
            <div class="link">${esc(linkFor(s.code))}</div>
          </div>
          <div class="actions">
            <button class="small" data-act="copy">Copy link</button>
            ${st !== 'ended' ? `<a class="btn small ${st === 'live' ? 'primary' : ''}" href="/room/${s.code}" target="_blank">${st === 'live' ? 'Join now' : 'Open'}</a>` : ''}
            ${st === 'live' ? '<button class="small danger" data-act="end">End now</button>' : ''}
            <button class="small danger" data-act="delete" title="Delete slot">Delete</button>
          </div>
          ${s.recordings.length ? `<div class="recs"><span class="muted" style="align-self:center">Recordings:</span>${s.recordings.map((r, i) => `
            <span class="rec">
              ${s.recordings.length > 1 ? `Part ${i + 1} · ` : ''}${fmtTime(r.started_at)} · ${fmtSize(r.size)}${r.finished_at ? '' : ' · recording…'}
              <button class="small" data-act="play" data-rec="${r.id}">Play</button>
              <a class="btn small" href="/api/recordings/${r.id}?download=1">Download</a>
              <button class="small danger" data-act="delrec" data-rec="${r.id}" title="Delete recording">✕</button>
            </span>`).join('')}</div>` : ''}
        </div>`;
      }).join('')}
    </div>`).join('');
}
$('show-past').onchange = renderSlots;

$('slot-list').onclick = async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const slot = slots.find((s) => s.id === +btn.closest('.slot').dataset.id);
  const act = btn.dataset.act;
  try {
    if (act === 'copy') {
      await navigator.clipboard.writeText(linkFor(slot.code)).catch(() => prompt('Copy this link:', linkFor(slot.code)));
      toast('Link copied.');
    } else if (act === 'end') {
      if (!confirm(`End "${slot.title}" now for everyone?`)) return;
      await api(`/api/slots/${slot.id}/end`, { method: 'POST' });
      loadSlots();
    } else if (act === 'delete') {
      if (!confirm(`Delete "${slot.title}"? Its link will stop working and its recordings will be deleted.`)) return;
      await api(`/api/slots/${slot.id}`, { method: 'DELETE' });
      loadSlots();
    } else if (act === 'play') {
      $('player-title').textContent = slot.title;
      $('player-video').src = `/api/recordings/${btn.dataset.rec}`;
      $('player').showModal();
      $('player-video').play().catch(() => {});
    } else if (act === 'delrec') {
      if (!confirm('Delete this recording permanently?')) return;
      await api(`/api/recordings/${btn.dataset.rec}`, { method: 'DELETE' });
      loadSlots();
    }
  } catch (err) {
    toast(err.message);
  }
};
const closePlayer = () => { $('player-video').pause(); $('player-video').removeAttribute('src'); $('player').close(); };
$('player-close').onclick = closePlayer;
$('player').addEventListener('cancel', closePlayer);

// ---------- Boot ----------
function showDashboard(user) {
  $('auth-view').classList.add('hidden');
  $('dash-view').classList.remove('hidden');
  $('me-name').textContent = user.name;
  const tomorrow = new Date(Date.now() + 86400000);
  $('d-date').value = localDate(tomorrow);
  $('o-date').value = localDate(new Date());
  renderPreview();
  loadSlots();
  setInterval(loadSlots, 20000);
}
api('/api/me')
  .then(({ user }) => showDashboard(user))
  .catch(() => $('auth-view').classList.remove('hidden'));
