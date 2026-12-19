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
function friendlyAuthError(msg, kind = 'signup') {
  if (/invalid login/i.test(msg)) return 'Wrong email or password.';
  if (/email not confirmed/i.test(msg)) return 'Please confirm your email first: click the link in the confirmation email we sent you.';
  if (/email rate limit|over_email_send_rate_limit/i.test(msg))
    return kind === 'reset'
      ? 'Too many emails have been sent in the last hour, so we can’t send a reset link right now. Please try again in about an hour.'
      : 'Too many sign-up emails have been sent in the last hour, so new sign-ups are paused for now. Please try again in about an hour.';
  if (/only request this after|too many|rate limit/i.test(msg)) return 'Please wait a minute before trying again.';
  if (/already registered/i.test(msg)) return 'An account with this email already exists. Log in, or use "Forgot password?".';
  return msg;
}
let mode = 'login';
function setMode(m) {
  mode = m;
  $('tab-login').classList.toggle('active', m === 'login');
  $('tab-signup').classList.toggle('active', m === 'signup');
  $('name-field').classList.toggle('hidden', m === 'login');
  $('a-name').required = m === 'signup';
  $('forgot-row').classList.toggle('hidden', m !== 'login');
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
      // Supabase answers a sign-up for an existing email with a user that has no identities.
      if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
        setMode('login');
        $('auth-error').textContent = 'An account with this email already exists. Log in, or use "Forgot password?" if you don’t remember the password.';
        return;
      }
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
    $('auth-error').textContent = friendlyAuthError(err.message);
  } finally {
    $('auth-submit').disabled = false;
  }
};
// ---------- Password reset ----------
// Which part of the login card is showing: the login/sign-up form, "forgot password", or "set a new password".
function showAuthPanel(panel) {
  $('auth-view').classList.remove('hidden');
  $('dash-view').classList.add('hidden');
  document.querySelector('#auth-view .tabs').classList.toggle('hidden', panel !== 'login');
  $('auth-form').classList.toggle('hidden', panel !== 'login');
  $('forgot-form').classList.toggle('hidden', panel !== 'forgot');
  $('reset-form').classList.toggle('hidden', panel !== 'reset');
}
$('forgot-link').onclick = () => {
  $('f-email').value = $('a-email').value;
  $('forgot-error').textContent = '';
  $('forgot-done').classList.add('hidden');
  $('forgot-submit').classList.remove('hidden');
  showAuthPanel('forgot');
  $('f-email').focus();
};
$('forgot-back').onclick = () => { showAuthPanel('login'); setMode('login'); };
$('forgot-form').onsubmit = async (e) => {
  e.preventDefault();
  $('forgot-error').textContent = '';
  $('forgot-submit').disabled = true;
  try {
    const email = $('f-email').value.trim();
    check(await sb.auth.resetPasswordForEmail(email, { redirectTo: `${location.origin}/` }));
    $('forgot-done').textContent = `If there's an account for ${email}, a reset link is on its way. Check your inbox and spam folder. The link works once and expires after an hour.`;
    $('forgot-done').classList.remove('hidden');
    $('forgot-submit').classList.add('hidden');
  } catch (err) {
    $('forgot-error').textContent = friendlyAuthError(err.message, 'reset');
  } finally {
    $('forgot-submit').disabled = false;
  }
};

// Arriving from the reset email: the URL carries a one-time login marked type=recovery.
let recovering = /type=recovery/.test(location.hash);
function showResetForm(user) {
  recovering = true;
  $('reset-for').textContent = user?.email ? `For ${user.email}` : '';
  $('reset-error').textContent = '';
  showAuthPanel('reset');
  $('r-pass').focus();
}
$('reset-form').onsubmit = async (e) => {
  e.preventDefault();
  $('reset-error').textContent = '';
  const pass = $('r-pass').value;
  if (pass.length < 6) return ($('reset-error').textContent = 'Password must be at least 6 characters.');
  if (pass !== $('r-pass2').value) return ($('reset-error').textContent = 'The two passwords don’t match.');
  $('reset-submit').disabled = true;
  try {
    const { user } = check(await sb.auth.updateUser({ password: pass }));
    recovering = false;
    history.replaceState(null, '', location.pathname);
    toast('Your password has been changed.', 3000);
    showDashboard(user);
  } catch (err) {
    $('reset-error').textContent = /different from the old/i.test(err.message) ? 'Please choose a password you haven’t used before.' : err.message;
  } finally {
    $('reset-submit').disabled = false;
  }
};

$('logout').onclick = async () => {
  await sb.auth.signOut();
  location.reload();
};

// ---------- Slot creation ----------
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0]; // Monday first
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const fmtMin = (min) => fmtTime(new Date(2000, 0, 1, Math.floor(min / 60), min % 60).getTime());

function weeklyPlan() {
  const days = [...document.querySelectorAll('#d-days input:checked')].map((i) => +i.value);
  const first = $('d-first').value, count = +$('d-count').value, len = +$('d-len').value, gap = +$('d-gap').value;
  if (!first || !count || !len) return { days, times: [] };
  const times = Array.from({ length: Math.min(count, 48) }, (_, i) => toMin(first) + i * (len + gap)).map((start) => ({ start, len }));
  return { days, times };
}
function renderPreview() {
  const { days, times } = weeklyPlan();
  if (!days.length) return ($('d-preview').textContent = 'Pick at least one day.');
  const dayList = DAY_ORDER.filter((d) => days.includes(d)).map((d) => DAY_NAMES[d].slice(0, 3)).join(', ');
  const n = days.length * times.length;
  $('d-preview').textContent = `Every ${dayList}: ${times.map((t) => `${fmtMin(t.start)}–${fmtMin(t.start + t.len)}`).join(' · ')}. ` +
    `${n} permanent link${n === 1 ? '' : 's'}, one per day and time.`;
}
['d-first', 'd-count', 'd-len', 'd-gap', 'd-title'].forEach((id) => $(id).addEventListener('input', renderPreview));
$('d-days').addEventListener('change', renderPreview);

async function insertRows(rows) {
  const out = [];
  for (let i = 0; i < rows.length; i += 100) out.push(...check(await sb.from('ms_slots').insert(rows.slice(i, i + 100)).select('id')));
  return out;
}
const weeklyRow = (title, day, start, len) => ({ title: (title || 'Meeting').slice(0, 120), recur_days: [day], start_min: start, duration_min: len, tz: TZ });

$('day-form').onsubmit = async (e) => {
  e.preventDefault();
  $('day-error').textContent = '';
  try {
    const { days, times } = weeklyPlan();
    if (!days.length) throw new Error('Pick at least one day.');
    if (!times.length) throw new Error('Fill in the start time, number of slots and length.');
    if (times.some((t) => t.start + t.len > 24 * 60)) throw new Error('Some slots would run past midnight. Use fewer slots, a shorter length or an earlier start.');
    const title = $('d-title').value.trim() || 'Meeting';
    const rows = [];
    for (const d of DAY_ORDER.filter((x) => days.includes(x)))
      times.forEach((t, i) => rows.push(weeklyRow(times.length > 1 ? `${title} ${i + 1}` : title, d, t.start, t.len)));
    const r = await insertRows(rows);
    toast(`Created ${r.length} weekly slot${r.length > 1 ? 's' : ''}. Each link stays the same every week.`, 3500);
    loadSlots();
  } catch (err) {
    $('day-error').textContent = err.message;
  }
};

$('o-repeat').onchange = () => {
  const weekly = $('o-repeat').value === 'weekly';
  $('o-day-field').classList.toggle('hidden', !weekly);
  $('o-date-field').classList.toggle('hidden', weekly);
};
$('one-form').onsubmit = async (e) => {
  e.preventDefault();
  $('one-error').textContent = '';
  try {
    const title = $('o-title').value.trim() || 'Meeting';
    const sMin = toMin($('o-start').value);
    let eMin = toMin($('o-end').value);
    if (eMin <= sMin) eMin += 24 * 60; // e.g. 23:30 → 00:15 next day
    const len = eMin - sMin;
    if (len < 5 || len > 720) throw new Error('A meeting must be between 5 minutes and 12 hours long.');
    if ($('o-repeat').value === 'weekly') {
      await insertRows([weeklyRow(title, +$('o-day').value, sMin, len)]);
    } else {
      const date = $('o-date').value;
      if (!date) throw new Error('Pick a date.');
      const start = toMs(date, $('o-start').value), end = start + len * 60000;
      if (end <= Date.now()) throw new Error('That time slot is already in the past.');
      await insertRows([{ title, start_at: new Date(start).toISOString(), end_at: new Date(end).toISOString() }]);
    }
    toast('Slot added.');
    loadSlots();
  } catch (err) {
    $('one-error').textContent = err.message;
  }
};

// ---------- Slot list ----------
let slots = [];
const expanded = new Set(); // slots whose full recording list is shown
const folderOf = (slot, rec) => `${slot.code}/${rec.id}-${rec.upload_key}`;
async function loadSlots() {
  try {
    const rows = check(await sb.from('ms_slots')
      .select('id, title, code, recur_days, start_min, duration_min, tz, occ_start:ms_occ_start, occ_end:ms_occ_end, ms_recordings(id, upload_key, started_at, finished_at, parts, size, occ_start)')
      .eq('user_id', me.id) // admins can read every slot; the dashboard shows only your own
      .order('id'));
    slots = rows.map((s) => ({
      ...s,
      weekly: !!s.recur_days,
      start_at: Date.parse(s.occ_start),
      end_at: Date.parse(s.occ_end),
      recordings: s.ms_recordings
        .filter((r) => r.parts > 0)
        .map((r) => ({ ...r, started_at: Date.parse(r.started_at), occ_start: r.occ_start ? Date.parse(r.occ_start) : Date.parse(r.started_at) }))
        .sort((a, b) => b.started_at - a.started_at), // newest first
    }));
    renderSlots();
  } catch (err) {
    toast(err.message);
  }
}
function statusOf(s) {
  const now = Date.now();
  return now < s.start_at ? 'upcoming' : now < s.end_at ? 'live' : 'ended';
}
const fmtShortDate = (ms) => new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });

function slotRow(s) {
  const st = statusOf(s);
  const tzNote = s.weekly && s.tz !== TZ ? ` <span class="muted" title="Created in ${esc(s.tz)} time">(${esc(s.tz)})</span>` : '';
  const badge = s.weekly ? (st === 'live' ? '<span class="badge live">live now</span>' : '<span class="badge weekly">weekly</span>') : `<span class="badge ${st}">${st}</span>`;
  const next = s.weekly && st !== 'live' ? `<div class="next">Next: ${esc(fmtShortDate(s.start_at))}</div>` : '';
  const recs = expanded.has(s.id) ? s.recordings : s.recordings.slice(0, 6);
  // Number parts within the same meeting (e.g. if the recorder changed mid-meeting).
  const partOf = (r) => {
    const same = s.recordings.filter((x) => x.occ_start === r.occ_start).sort((a, b) => a.started_at - b.started_at);
    return same.length > 1 ? ` · part ${same.indexOf(r) + 1}` : '';
  };
  return `
    <div class="slot" data-id="${s.id}">
      <div><div class="time">${fmtTime(s.start_at)} – ${fmtTime(s.end_at)}</div>${next}</div>
      <div>
        <div class="title">${esc(s.title)}${badge}${tzNote}</div>
        <div class="link">${esc(linkFor(s.code))}</div>
      </div>
      <div class="actions">
        <button class="small" data-act="copy">Copy link</button>
        ${st !== 'ended' ? `<a class="btn small ${st === 'live' ? 'primary' : ''}" href="/room/${s.code}" target="_blank">${st === 'live' ? 'Join now' : 'Open'}</a>` : ''}
        ${st === 'live' ? '<button class="small danger" data-act="end">End now</button>' : ''}
        <button class="small danger" data-act="delete" title="Delete slot">Delete</button>
      </div>
      ${s.recordings.length ? `<div class="recs"><span class="muted" style="align-self:center">Recordings:</span>${recs.map((r) => `
        <span class="rec">
          ${esc(fmtShortDate(r.started_at))}, ${fmtTime(r.started_at)}${partOf(r)} · ${fmtSize(r.size)}${r.finished_at || Date.now() > s.end_at || r.occ_start !== s.start_at ? '' : ' · recording…'}
          <button class="small" data-act="play" data-rec="${r.id}">Play</button>
          <button class="small" data-act="download" data-rec="${r.id}">Download</button>
          <button class="small danger" data-act="delrec" data-rec="${r.id}" title="Delete recording">✕</button>
        </span>`).join('')}
        ${s.recordings.length > 6 ? `<button class="small" data-act="morerecs">${expanded.has(s.id) ? 'Show fewer' : `Show all ${s.recordings.length}`}</button>` : ''}
      </div>` : ''}
    </div>`;
}

function renderSlots() {
  const showPast = $('show-past').checked;
  const weekly = slots.filter((s) => s.weekly);
  const once = slots.filter((s) => !s.weekly && (showPast || statusOf(s) !== 'ended' || (s.recordings.length && Date.now() - s.end_at < 24 * 3600e3)));
  const el = $('slot-list');
  if (!weekly.length && !once.length) {
    el.innerHTML = '<div class="empty">No meetings yet. Create a weekly schedule above.</div>';
    return;
  }
  let html = '';
  if (weekly.length) {
    // Group by the weekday each slot falls on in the viewer's time zone.
    const byDay = new Map(DAY_ORDER.map((d) => [d, []]));
    for (const s of weekly) byDay.get(new Date(s.start_at).getDay()).push(s);
    html += '<h2 class="section-title">Weekly meetings <span class="muted">· same link every week</span></h2>';
    for (const [d, list] of byDay) {
      if (!list.length) continue;
      list.sort((a, b) => (new Date(a.start_at).getHours() * 60 + new Date(a.start_at).getMinutes()) - (new Date(b.start_at).getHours() * 60 + new Date(b.start_at).getMinutes()));
      html += `<div class="day"><h2>Every ${DAY_NAMES[d]}</h2>${list.map(slotRow).join('')}</div>`;
    }
  }
  if (once.length) {
    html += '<h2 class="section-title">One-time meetings</h2>';
    const byDate = new Map();
    for (const s of once.sort((a, b) => a.start_at - b.start_at)) {
      const k = localDate(new Date(s.start_at));
      if (!byDate.has(k)) byDate.set(k, []);
      byDate.get(k).push(s);
    }
    for (const list of byDate.values()) html += `<div class="day"><h2>${esc(fmtDay(list[0].start_at))}</h2>${list.map(slotRow).join('')}</div>`;
  }
  el.innerHTML = html;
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
    if (act === 'morerecs') {
      expanded.has(slot.id) ? expanded.delete(slot.id) : expanded.add(slot.id);
      return renderSlots();
    } else if (act === 'copy') {
      await navigator.clipboard.writeText(linkFor(slot.code)).catch(() => prompt('Copy this link:', linkFor(slot.code)));
      toast('Link copied.');
    } else if (act === 'end') {
      if (!confirm(`End "${slot.title}" now for everyone?${slot.weekly ? ' Only today\'s meeting ends; the link works again next week.' : ''}`)) return;
      check(await sb.from('ms_slots').update({ ended_early_at: new Date().toISOString() }).eq('id', slot.id));
      const ch = sb.channel(`ms-room-${slot.code}`);
      await ch.send({ type: 'broadcast', event: 'end', payload: { reason: 'The host ended the meeting.' } }).catch(() => {});
      sb.removeChannel(ch);
      loadSlots();
    } else if (act === 'delete') {
      if (!confirm(`Delete "${slot.title}"${slot.weekly ? ' (every week)' : ''}? Its link will stop working and all its recordings will be deleted.`)) return;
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
let me = null;
function showDashboard(user) {
  if (booted) return;
  booted = true;
  me = user;
  sb.rpc('ms_is_admin').then(({ data }) => data && $('admin-link').classList.remove('hidden'));
  $('auth-view').classList.add('hidden');
  $('dash-view').classList.remove('hidden');
  $('me-name').textContent = user.user_metadata?.name || user.email;
  $('o-date').value = localDate(new Date());
  $('o-date').min = localDate(new Date());
  renderPreview();
  loadSlots();
  setInterval(loadSlots, 20000);
}
// An expired or already-used email link comes back with an error in the URL.
const linkError = new URLSearchParams(location.hash.slice(1)).get('error_description');
if (linkError) {
  recovering = false;
  history.replaceState(null, '', location.pathname);
  $('auth-error').textContent = /expired|invalid/i.test(linkError)
    ? 'That email link has expired or was already used. Request a new one with "Forgot password?".'
    : linkError.replace(/\+/g, ' ');
}
sb.auth.getSession().then(({ data }) => {
  if (recovering) return data.session ? showResetForm(data.session.user) : showAuthPanel('login');
  if (data.session) showDashboard(data.session.user);
  else $('auth-view').classList.remove('hidden');
});
// Arriving from an email confirmation link logs the user in; a reset link asks for a new password first.
sb.auth.onAuthStateChange((event, session) => {
  if (event === 'PASSWORD_RECOVERY') return showResetForm(session?.user);
  if (recovering) return;
  if (session && (event === 'SIGNED_IN' || event === 'INITIAL_SESSION')) showDashboard(session.user);
});
