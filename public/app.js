// Dashboard: login/sign-up, slot creation, slot list with links and recordings (Supabase backend).
const $ = (id) => document.getElementById(id);
const BUCKET = 'meetslots-recordings';
const toast = (msg, ms = 2600) => {
  const t = document.createElement('div');
  t.className = 'toast'; t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), ms);
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtDay = (ms) => new Date(ms).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const fmtSize = (b) => (b > 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.ceil(b / 1e3) + ' KB');
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const toMs = (date, time) => new Date(`${date}T${time}`).getTime(); // interpreted in the browser's time zone
const linkFor = (code) => `${location.origin}/room/${code}`;
const check = ({ data, error }) => {
  if (error) throw new Error(error.message || 'Something went wrong.');
  return data;
};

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
  $('auth-submit').disabled = true;
  const email = $('a-email').value.trim(), password = $('a-pass').value;
  try {
    if (mode === 'signup') {
      const name = $('a-name').value.trim();
      if (password.length < 6) throw new Error('Password must be at least 6 characters.');
      const data = check(await sb.auth.signUp({ email, password, options: { data: { name }, emailRedirectTo: location.origin } }));
      if (!data.session) {
        setMode('login');
        $('auth-error').textContent = 'Account created. Check your email for a confirmation link, then log in here.';
        return;
      }
      showDashboard(data.user);
    } else {
      const data = check(await sb.auth.signInWithPassword({ email, password }));
      showDashboard(data.user);
    }
  } catch (err) {
    $('auth-error').textContent = /invalid login/i.test(err.message) ? 'Wrong email or password.' : err.message;
  } finally {
    $('auth-submit').disabled = false;
  }
};
$('logout').onclick = async () => {
  await sb.auth.signOut();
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

async function insertSlots(list) {
  for (const s of list) {
    if (s.end_at <= s.start_at) throw new Error('End time must be after start time.');
    if (s.end_at - s.start_at > 12 * 3600e3) throw new Error('A meeting can be at most 12 hours long.');
    if (s.end_at <= Date.now()) throw new Error('That time slot is already in the past.');
  }
  const rows = list.map((s) => ({
    title: (s.title || 'Meeting').slice(0, 120),
    start_at: new Date(s.start_at).toISOString(),
    end_at: new Date(s.end_at).toISOString(),
  }));
  return check(await sb.from('ms_slots').insert(rows).select('id'));
}

$('day-form').onsubmit = async (e) => {
  e.preventDefault();
  $('day-error').textContent = '';
  try {
    const slots = daySlots().filter((s) => s.end_at > Date.now());
    if (!slots.length) throw new Error('All of those slots are already in the past.');
    const r = await insertSlots(slots);
    toast(`Created ${r.length} slot${r.length > 1 ? 's' : ''}, each with its own link.`);
    loadSlots();
  } catch (err) {
    $('day-error').textContent = err.message;
  }
};
$('one-form').onsubmit = async (e) => {
  e.preventDefault();
  $('one-error').textContent = '';
  const date = $('o-date').value;
  const start = toMs(date, $('o-start').value);
  let end = toMs(date, $('o-end').value);
  if (end <= start) end += 24 * 3600 * 1000; // e.g. 23:30 → 00:15 next day
  try {
    await insertSlots([{ title: $('o-title').value.trim(), start_at: start, end_at: end }]);
    toast('Slot added.');
    loadSlots();
  } catch (err) {
    $('one-error').textContent = err.message;
  }
};

// ---------- Slot list ----------
let slots = [];
const folderOf = (slot, rec) => `${slot.code}/${rec.id}-${rec.upload_key}`;
async function loadSlots() {
  try {
    const rows = check(await sb.from('ms_slots')
      .select('id, title, code, start_at, end_at, ended_early_at, ms_recordings(id, upload_key, started_at, finished_at, parts, size)')
      .order('start_at'));
    slots = rows.map((s) => {
      const end = Date.parse(s.end_at), early = s.ended_early_at ? Date.parse(s.ended_early_at) : Infinity;
      return {
        ...s,
        start_at: Date.parse(s.start_at),
        end_at: Math.min(end, early),
        recordings: s.ms_recordings
          .filter((r) => r.parts > 0)
          .map((r) => ({ ...r, started_at: Date.parse(r.started_at) }))
          .sort((a, b) => a.started_at - b.started_at),
      };
    });
    renderSlots();
  } catch (err) {
    toast(err.message);
  }
}
function statusOf(s) {
  const now = Date.now();
  return now < s.start_at ? 'upcoming' : now < s.end_at ? 'live' : 'ended';
}
function renderSlots() {
  const showPast = $('show-past').checked;
  const list = slots.filter((s) => showPast || statusOf(s) !== 'ended' || (s.recordings.length && Date.now() - s.end_at < 24 * 3600e3));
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
              ${s.recordings.length > 1 ? `Part ${i + 1} · ` : ''}${fmtTime(r.started_at)} · ${fmtSize(r.size)}${r.finished_at || st === 'ended' ? '' : ' · recording…'}
              <button class="small" data-act="play" data-rec="${r.id}">Play</button>
              <button class="small" data-act="download" data-rec="${r.id}">Download</button>
              <button class="small danger" data-act="delrec" data-rec="${r.id}" title="Delete recording">✕</button>
            </span>`).join('')}</div>` : ''}
        </div>`;
      }).join('')}
    </div>`).join('');
}
$('show-past').onchange = renderSlots;

// Recordings are saved as numbered chunks; join them back into one WebM file.
async function listParts(folder) {
  const files = [];
  for (let offset = 0; ; offset += 1000) {
    const page = check(await sb.storage.from(BUCKET).list(folder, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } }));
    files.push(...page.filter((f) => f.name.endsWith('.webm')));
    if (page.length < 1000) break;
  }
  return files.map((f) => `${folder}/${f.name}`).sort();
}
async function buildRecording(slot, rec, onProgress) {
  const paths = await listParts(folderOf(slot, rec));
  if (!paths.length) throw new Error('This recording has no data.');
  const signed = check(await sb.storage.from(BUCKET).createSignedUrls(paths, 3600));
  const blobs = new Array(signed.length);
  let done = 0, next = 0;
  const worker = async () => {
    while (next < signed.length) {
      const i = next++;
      const res = await fetch(signed[i].signedUrl);
      if (!res.ok) throw new Error('Could not download part of the recording.');
      blobs[i] = await res.blob();
      onProgress(++done / signed.length);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return new Blob(blobs, { type: 'video/webm' });
}
async function removeFolder(folder) {
  const paths = await listParts(folder);
  for (let i = 0; i < paths.length; i += 500) check(await sb.storage.from(BUCKET).remove(paths.slice(i, i + 500)));
}
const fileName = (slot, rec) => `${slot.title.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') || 'meeting'}_${localDate(new Date(rec.started_at))}_${fmtTime(rec.started_at).replace(/[^\w]+/g, '')}.webm`;

let playerUrl = null;
$('slot-list').onclick = async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const slot = slots.find((s) => s.id === +btn.closest('.slot').dataset.id);
  const rec = slot.recordings.find((r) => r.id === +btn.dataset.rec);
  const act = btn.dataset.act;
  const label = btn.textContent;
  try {
    if (act === 'copy') {
      await navigator.clipboard.writeText(linkFor(slot.code)).catch(() => prompt('Copy this link:', linkFor(slot.code)));
      toast('Link copied.');
    } else if (act === 'end') {
      if (!confirm(`End "${slot.title}" now for everyone?`)) return;
      check(await sb.from('ms_slots').update({ ended_early_at: new Date().toISOString() }).eq('id', slot.id));
      const ch = sb.channel(`ms-room-${slot.code}`);
      await ch.send({ type: 'broadcast', event: 'end', payload: { reason: 'The host ended the meeting.' } }).catch(() => {});
      sb.removeChannel(ch);
      loadSlots();
    } else if (act === 'delete') {
      if (!confirm(`Delete "${slot.title}"? Its link will stop working and its recordings will be deleted.`)) return;
      btn.disabled = true;
      for (const r of slot.recordings) await removeFolder(folderOf(slot, r));
      check(await sb.from('ms_slots').delete().eq('id', slot.id));
      loadSlots();
    } else if (act === 'play' || act === 'download') {
      btn.disabled = true;
      const blob = await buildRecording(slot, rec, (p) => (btn.textContent = `${Math.round(p * 100)}%`));
      if (playerUrl) URL.revokeObjectURL(playerUrl);
      playerUrl = URL.createObjectURL(blob);
      if (act === 'play') {
        $('player-title').textContent = slot.title;
        const v = $('player-video');
        v.src = playerUrl;
        $('player').showModal();
        // Browser-made WebM files don't store their length; seek to the end once so the player learns it.
        v.onloadedmetadata = () => {
          if (v.duration !== Infinity) return v.play().catch(() => {});
          v.ontimeupdate = () => { v.ontimeupdate = null; v.currentTime = 0; v.play().catch(() => {}); };
          v.currentTime = 1e101;
        };
      } else {
        const a = Object.assign(document.createElement('a'), { href: playerUrl, download: fileName(slot, rec) });
        document.body.appendChild(a); a.click(); a.remove();
      }
    } else if (act === 'delrec') {
      if (!confirm('Delete this recording permanently?')) return;
      await removeFolder(folderOf(slot, rec));
      check(await sb.from('ms_recordings').delete().eq('id', rec.id));
      loadSlots();
    }
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
    if (act === 'play' || act === 'download') btn.textContent = label;
  }
};
const closePlayer = () => { $('player-video').pause(); $('player-video').removeAttribute('src'); $('player').close(); };
$('player-close').onclick = closePlayer;
$('player').addEventListener('cancel', closePlayer);

// ---------- Boot ----------
let booted = false;
function showDashboard(user) {
  if (booted) return;
  booted = true;
  $('auth-view').classList.add('hidden');
  $('dash-view').classList.remove('hidden');
  $('me-name').textContent = user.user_metadata?.name || user.email;
  $('d-date').value = localDate(new Date(Date.now() + 86400000));
  $('o-date').value = localDate(new Date());
  renderPreview();
  loadSlots();
  setInterval(loadSlots, 20000);
}
sb.auth.getSession().then(({ data }) => {
  if (data.session) showDashboard(data.session.user);
  else $('auth-view').classList.remove('hidden');
});
// Arriving from an email confirmation link logs the user in.
sb.auth.onAuthStateChange((event, session) => {
  if (session && (event === 'SIGNED_IN' || event === 'INITIAL_SESSION')) showDashboard(session.user);
});
