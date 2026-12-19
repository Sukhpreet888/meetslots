// Super admin page: every account, their meetings and recordings, and account help (reset email, temporary password, delete).
const $ = (id) => document.getElementById(id);
const BUCKET = 'meetslots-recordings';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const check = ({ data, error }) => { if (error) throw new Error(error.message); return data; };
const toast = (msg, ms = 2800) => {
  const t = Object.assign(document.createElement('div'), { className: 'toast', textContent: msg });
  document.body.appendChild(t);
  setTimeout(() => t.remove(), ms);
};
const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtDate = (v) => (v ? new Date(v).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const fmtShortDate = (ms) => new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
const fmtSize = (b) => (b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : b > 0 ? Math.ceil(b / 1e3) + ' KB' : '0');
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const STORAGE_LIMIT = 1e9; // Supabase free plan: 1 GB of file storage

let users = [], slotsByUser = new Map(), open = new Set();

async function boot() {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return (location.href = '/');
  $('me-name').textContent = session.user.user_metadata?.name || session.user.email;
  const { data: isAdmin } = await sb.rpc('ms_is_admin');
  if (!isAdmin) {
    $('denied').innerHTML = 'This page is only for MeetSlots admins. <a href="/">Back to your dashboard</a>';
    return $('denied').classList.remove('hidden');
  }
  $('admin').classList.remove('hidden');
  await load();
}

async function load() {
  try {
    users = check(await sb.rpc('ms_admin_users'));
    const slots = check(await sb.from('ms_slots')
      .select('id, user_id, title, code, recur_days, occ_start:ms_occ_start, occ_end:ms_occ_end, ms_recordings(id, upload_key, started_at, finished_at, parts, size, recorder_name)')
      .order('id'));
    slotsByUser = new Map();
    for (const s of slots) {
      s.start_at = Date.parse(s.occ_start); s.end_at = Date.parse(s.occ_end);
      s.recordings = s.ms_recordings.filter((r) => r.parts > 0).sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
      if (!slotsByUser.has(s.user_id)) slotsByUser.set(s.user_id, []);
      slotsByUser.get(s.user_id).push(s);
    }
    render();
  } catch (err) {
    toast(err.message, 5000);
  }
}

function render() {
  const bytes = users.reduce((n, u) => n + Number(u.recording_bytes), 0);
  const slotCount = users.reduce((n, u) => n + Number(u.slots), 0);
  const recCount = users.reduce((n, u) => n + Number(u.recordings), 0);
  const live = [...slotsByUser.values()].flat().filter((s) => Date.now() >= s.start_at && Date.now() < s.end_at).length;
  $('stats').innerHTML = [
    ['Accounts', users.length], ['Slots', slotCount], ['Live now', live], ['Recordings', recCount],
    ['Storage used', `${fmtSize(bytes)} <span class="muted">of 1 GB</span>`],
  ].map(([k, v]) => `<div class="stat"><div class="muted">${k}</div><div class="stat-v">${v}</div></div>`).join('') +
    (bytes > 0.8 * STORAGE_LIMIT ? '<div class="stat warn-stat">Storage is almost full. Delete old recordings or upgrade Supabase.</div>' : '');

  const q = $('search').value.trim().toLowerCase();
  const list = users.filter((u) => !q || u.email?.toLowerCase().includes(q) || (u.name || '').toLowerCase().includes(q));
  $('users').innerHTML = list.length ? list.map(userCard).join('') : '<div class="empty">No matching accounts.</div>';
}

function userCard(u) {
  const slots = slotsByUser.get(u.id) || [];
  const isOpen = open.has(u.id);
  return `
  <div class="ucard" data-user="${u.id}">
    <div class="urow">
      <div>
        <div class="title">${esc(u.email)}${u.is_admin ? '<span class="badge weekly">admin</span>' : ''}${u.is_me ? '<span class="badge upcoming">you</span>' : ''}${u.confirmed ? '' : '<span class="badge ended">email not confirmed</span>'}</div>
        <div class="muted" style="font-size:13px">${u.name ? esc(u.name) + ' · ' : ''}Joined ${fmtDate(u.created_at)} · Last login ${u.last_sign_in_at ? fmtDate(u.last_sign_in_at) : 'never'}</div>
      </div>
      <div class="muted ucounts">${u.slots} slot${u.slots == 1 ? '' : 's'} · ${u.recordings} recording${u.recordings == 1 ? '' : 's'} · ${fmtSize(Number(u.recording_bytes))}</div>
      <div class="actions">
        <button class="small" data-act="toggle">${isOpen ? 'Hide meetings' : 'Meetings'}</button>
        <button class="small" data-act="reset">Send reset email</button>
        <button class="small" data-act="temp">Set temporary password</button>
        ${u.is_me || u.is_admin ? '' : '<button class="small danger" data-act="deluser">Delete account</button>'}
      </div>
    </div>
    ${isOpen ? `<div class="umeetings">${slots.length ? slots.map(slotLine).join('') : '<div class="muted">No MeetSlots meetings.</div>'}</div>` : ''}
  </div>`;
}

function slotLine(s) {
  const live = Date.now() >= s.start_at && Date.now() < s.end_at;
  const when = s.recur_days
    ? `Every ${DAY_NAMES[new Date(s.start_at).getDay()]} ${fmtTime(s.start_at)}–${fmtTime(s.end_at)}`
    : `${fmtShortDate(s.start_at)} ${fmtTime(s.start_at)}–${fmtTime(s.end_at)}`;
  const link = `${location.origin}/room/${s.code}`;
  return `
  <div class="mline" data-slot="${s.id}">
    <div><b>${esc(s.title)}</b> <span class="muted">· ${esc(when)}</span>${live ? '<span class="badge live">live</span>' : ''}
      <div class="link"><a href="${esc(link)}" target="_blank">${esc(link)}</a></div></div>
    <div class="actions"><button class="small danger" data-act="delslot">Delete slot</button></div>
    ${s.recordings.length ? `<div class="recs">${s.recordings.map((r) => `
      <span class="rec">${esc(fmtShortDate(Date.parse(r.started_at)))}, ${fmtTime(Date.parse(r.started_at))} · ${fmtSize(r.size)}${r.recorder_name ? ` · by ${esc(r.recorder_name)}` : ''}
        <button class="small" data-act="play" data-rec="${r.id}">Play</button>
        <button class="small" data-act="download" data-rec="${r.id}">Download</button>
        <button class="small danger" data-act="delrec" data-rec="${r.id}">✕</button></span>`).join('')}</div>` : ''}
  </div>`;
}

// ---------- Recordings (stored as 10-second chunks) ----------
const folderOf = (s, r) => `${s.code}/${r.id}-${r.upload_key}`;
async function listParts(folder) {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const page = check(await sb.storage.from(BUCKET).list(folder, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } }));
    out.push(...page.filter((f) => f.name.endsWith('.webm')).map((f) => `${folder}/${f.name}`));
    if (page.length < 1000) break;
  }
  return out.sort();
}
async function removeFolder(folder) {
  const paths = await listParts(folder);
  for (let i = 0; i < paths.length; i += 500) check(await sb.storage.from(BUCKET).remove(paths.slice(i, i + 500)));
}
async function buildRecording(s, r, onProgress) {
  const paths = await listParts(folderOf(s, r));
  if (!paths.length) throw new Error('This recording has no data.');
  const signed = check(await sb.storage.from(BUCKET).createSignedUrls(paths, 3600));
  const blobs = new Array(signed.length);
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < signed.length) {
      const i = next++;
      const res = await fetch(signed[i].signedUrl);
      if (!res.ok) throw new Error('Could not download part of the recording.');
      blobs[i] = await res.blob();
      onProgress(++done / signed.length);
    }
  }));
  return new Blob(blobs, { type: 'video/webm' });
}

// ---------- Actions ----------
let playerUrl = null, pwUser = null;
$('users').onclick = async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const u = users.find((x) => x.id === btn.closest('[data-user]').dataset.user);
  const slot = btn.closest('[data-slot]') && (slotsByUser.get(u.id) || []).find((s) => s.id === +btn.closest('[data-slot]').dataset.slot);
  const rec = slot && slot.recordings.find((r) => r.id === +btn.dataset.rec);
  const act = btn.dataset.act, label = btn.textContent;
  try {
    if (act === 'toggle') {
      open.has(u.id) ? open.delete(u.id) : open.add(u.id);
      return render();
    }
    if (act === 'reset') {
      if (!confirm(`Email a password reset link to ${u.email}?`)) return;
      const { error } = await sb.auth.resetPasswordForEmail(u.email, { redirectTo: `${location.origin}/` });
      if (error) throw new Error(/rate limit/i.test(error.message) ? 'Too many emails have been sent in the last hour. Try again later, or set a temporary password instead.' : error.message);
      return toast(`Reset link sent to ${u.email}.`);
    }
    if (act === 'temp') {
      pwUser = u;
      $('pw-for').textContent = `For ${u.email}`;
      $('pw-input').value = randomPassword();
      $('pw-error').textContent = '';
      return $('pw-dialog').showModal();
    }
    if (act === 'deluser') {
      const typed = prompt(`This permanently deletes ${u.email}, all their meetings and all their recordings. It also removes them from your other app that uses the same login list.\n\nType the email address to confirm:`);
      if (typed === null) return;
      if (typed.trim().toLowerCase() !== u.email.toLowerCase()) return toast('The email didn’t match. Nothing was deleted.');
      btn.disabled = true; btn.textContent = 'Deleting…';
      for (const s of slotsByUser.get(u.id) || []) for (const r of s.ms_recordings) await removeFolder(folderOf(s, r));
      check(await sb.rpc('ms_admin_delete_user', { p_user: u.id }));
      toast(`${u.email} was deleted.`);
      return load();
    }
    if (act === 'delslot') {
      if (!confirm(`Delete "${slot.title}" for ${u.email}? Its link stops working and its recordings are deleted.`)) return;
      for (const r of slot.ms_recordings) await removeFolder(folderOf(slot, r));
      check(await sb.from('ms_slots').delete().eq('id', slot.id));
      return load();
    }
    if (act === 'delrec') {
      if (!confirm('Delete this recording permanently?')) return;
      await removeFolder(folderOf(slot, rec));
      check(await sb.from('ms_recordings').delete().eq('id', rec.id));
      return load();
    }
    if (act === 'play' || act === 'download') {
      btn.disabled = true;
      const blob = await buildRecording(slot, rec, (p) => (btn.textContent = `${Math.round(p * 100)}%`));
      if (playerUrl) URL.revokeObjectURL(playerUrl);
      playerUrl = URL.createObjectURL(blob);
      if (act === 'download') {
        const a = Object.assign(document.createElement('a'), { href: playerUrl, download: `${slot.title.replace(/[^\w\- ]+/g, '').replace(/\s+/g, '_') || 'meeting'}_${rec.started_at.slice(0, 10)}.webm` });
        document.body.appendChild(a); a.click(); a.remove();
      } else {
        const v = $('player-video');
        $('player-title').textContent = `${slot.title} · ${u.email}`;
        v.src = playerUrl;
        $('player').showModal();
        v.onloadedmetadata = () => {
          if (v.duration !== Infinity) return v.play().catch(() => {});
          v.ontimeupdate = () => { v.ontimeupdate = null; v.currentTime = 0; v.play().catch(() => {}); };
          v.currentTime = 1e101; // learn the length of a browser-made WebM
        };
      }
    }
  } catch (err) {
    toast(err.message, 5000);
  } finally {
    if (act === 'play' || act === 'download') { btn.disabled = false; btn.textContent = label; }
  }
};

function randomPassword() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => abc[b % abc.length]).join('');
}
$('pw-gen').onclick = () => ($('pw-input').value = randomPassword());
$('pw-cancel').onclick = () => $('pw-dialog').close();
$('pw-form').onsubmit = async (e) => {
  e.preventDefault();
  $('pw-error').textContent = '';
  const pass = $('pw-input').value;
  if (pass.length < 8) return ($('pw-error').textContent = 'Use at least 8 characters.');
  $('pw-save').disabled = true;
  try {
    check(await sb.rpc('ms_admin_set_password', { p_user: pwUser.id, p_password: pass }));
    $('pw-dialog').close();
    await navigator.clipboard.writeText(pass).catch(() => {});
    toast(`Temporary password set for ${pwUser.email} and copied to your clipboard.`, 4000);
    load();
  } catch (err) {
    $('pw-error').textContent = err.message;
  } finally {
    $('pw-save').disabled = false;
  }
};

const closePlayer = () => { $('player-video').pause(); $('player-video').removeAttribute('src'); $('player').close(); };
$('player-close').onclick = closePlayer;
$('player').addEventListener('cancel', closePlayer);
$('search').oninput = render;
setInterval(load, 30000);
boot();
