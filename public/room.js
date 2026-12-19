// Meeting room: lobby, WebRTC mesh calls over Supabase Realtime, timer/auto-end, and recording to Supabase Storage.
const $ = (id) => document.getElementById(id);
const code = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() || '');
const BUCKET = 'meetslots-recordings';
const ICE = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }, ...(MEETSLOTS_CONFIG.turn ? [MEETSLOTS_CONFIG.turn] : [])] };
const MAX_PEOPLE = 12;
const show = (id, on = true) => $(id).classList.toggle('hidden', !on);
const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtDate = (ms) => new Date(ms).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
const fmtDur = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(sec).padStart(2, '0')}`;
};

let info, clockOffset = 0;
const now = () => Date.now() + clockOffset;

// Local media
let camTrack = null, micTrack = null, screenTrack = null;
let micOn = true, camOn = true;
// Session state
const clientId = crypto.randomUUID();
let channel = null, me = null, joined = false, ended = false, endAt = 0, recorder = null, localTile = null, pollTimer = null;
const peers = new Map(); // clientId -> { pc, name, isHost, stream, tile, pending: [], media }

function showMessage(title, body, { home = false, rejoin = false } = {}) {
  ['lobby', 'stage', 'controls', 'banner'].forEach((id) => show(id, false));
  show('timer', false); show('rec-ind', false);
  $('m-title').textContent = title;
  $('m-body').textContent = body;
  const a = $('m-home');
  if (rejoin) { a.textContent = 'Rejoin'; a.href = location.href; }
  else { a.textContent = 'Go to dashboard'; a.href = '/'; }
  show('m-home', home || rejoin);
  show('message');
}

async function fetchRoom() {
  const { data, error } = await sb.rpc('ms_get_room', { p_code: code });
  if (error) throw error;
  if (data) clockOffset = data.server_now - Date.now();
  return data;
}

// ---------- Lobby ----------
async function init() {
  try {
    info = await fetchRoom();
    if (!info) return showMessage('Meeting not found', 'This meeting link does not exist. Check the link and try again.');
  } catch {
    return showMessage('Can’t reach the server', 'Check your connection and reload.');
  }
  endAt = info.end_at;
  document.title = `${info.title} · MeetSlots`;
  $('r-title').textContent = info.title;
  const weekday = new Date(info.start_at).toLocaleDateString([], { weekday: 'long' });
  $('r-time').textContent = `${info.recurring ? `Every ${weekday} · ` : ''}${fmtTime(info.start_at)} – ${fmtTime(info.end_at)}`;
  if (info.status === 'ended') return showMessage('This meeting has ended', `It was scheduled for ${new Date(info.start_at).toLocaleString()} – ${fmtTime(info.end_at)}.`, { home: info.is_host });

  $('l-title').textContent = info.title;
  $('l-host').textContent = `Hosted by ${info.host_name} · ${info.recurring ? `Every ${weekday}, ${fmtTime(info.start_at)} – ${fmtTime(info.end_at)}. ${info.status === 'live' ? 'This week’s meeting is on now.' : `Next: ${fmtDate(info.start_at)}.`}` : `${fmtDate(info.start_at)}, ${fmtTime(info.start_at)} – ${fmtTime(info.end_at)}`}`;
  $('l-end').textContent = fmtTime(info.end_at);
  const { data: { session } } = await sb.auth.getSession();
  $('l-name').value = (info.is_host && session?.user.user_metadata?.name) || localStorage.getItem('meet-name') || '';
  show('lobby');
  await startLocalMedia();
  lobbyTick();
}

async function startLocalMedia() {
  const tryGet = (c) => navigator.mediaDevices?.getUserMedia(c).catch(() => null);
  const s = (await tryGet({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: { echoCancellation: true, noiseSuppression: true } }))
    || (await tryGet({ audio: true })) || (await tryGet({ video: true }));
  camTrack = s?.getVideoTracks()[0] || null;
  micTrack = s?.getAudioTracks()[0] || null;
  camOn = !!camTrack; micOn = !!micTrack;
  if (!s) $('l-error').textContent = 'No camera or microphone available. You can still join to watch and listen.';
  $('preview').srcObject = camTrack ? new MediaStream([camTrack]) : null;
  updateLobbyButtons();
}
function updateLobbyButtons() {
  $('l-mic').textContent = micOn ? '🎤 Mic on' : '🔇 Mic off';
  $('l-mic').classList.toggle('off', !micOn);
  $('l-mic').disabled = !micTrack;
  $('l-cam').textContent = camOn ? '📷 Camera on' : '📷 Camera off';
  $('l-cam').classList.toggle('off', !camOn);
  $('l-cam').disabled = !camTrack;
  show('preview-off', !camOn);
}
$('l-mic').onclick = () => { micOn = !micOn; if (micTrack) micTrack.enabled = micOn; updateLobbyButtons(); };
$('l-cam').onclick = () => { camOn = !camOn; if (camTrack) camTrack.enabled = camOn; updateLobbyButtons(); };

let lobbyTimer;
function lobbyTick() {
  clearTimeout(lobbyTimer);
  if (joined || ended) return;
  const wait = info.start_at - now();
  const upcoming = wait > 0;
  show('l-wait', upcoming);
  $('l-join').disabled = upcoming;
  $('l-join').textContent = upcoming ? 'Waiting for start…' : 'Join meeting';
  if (upcoming) {
    $('l-countdown').textContent = wait > 86400000 ? `${Math.floor(wait / 86400000)}d ${fmtDur(wait % 86400000)}` : fmtDur(wait);
    lobbyTimer = setTimeout(() => (info.start_at - now() <= 0 ? join() : lobbyTick()), 500);
  }
}
$('l-join').onclick = join;
$('l-name').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !$('l-join').disabled) join(); });

// ---------- Joining & signaling (Supabase Realtime presence + broadcast) ----------
async function join() {
  if (joined || ended || channel) return;
  const name = $('l-name').value.trim().slice(0, 40) || 'Guest';
  localStorage.setItem('meet-name', name);
  $('l-join').disabled = true;
  $('l-error').textContent = '';
  try {
    info = await fetchRoom();
  } catch {
    $('l-error').textContent = 'Can’t reach the server. Check your connection.';
    $('l-join').disabled = false;
    return;
  }
  if (!info || info.status === 'ended') return showMessage('This meeting has ended', 'The time slot for this meeting is over.', { home: info?.is_host });
  if (info.status === 'upcoming') { $('l-join').disabled = false; return lobbyTick(); }
  endAt = info.end_at;
  me = { name, isHost: !!info.is_host, joinedAt: now() };

  channel = sb.channel(`ms-room-${code}`, { config: { presence: { key: clientId }, broadcast: { self: false } } });
  channel
    .on('presence', { event: 'sync' }, reconcile)
    .on('presence', { event: 'join' }, ({ key, newPresences }) => joined && key !== clientId && !peers.has(key) && addChat(null, `${newPresences[0]?.name || 'Someone'} joined`))
    .on('presence', { event: 'leave' }, ({ key, leftPresences }) => joined && key !== clientId && addChat(null, `${leftPresences[0]?.name || 'Someone'} left`))
    .on('broadcast', { event: 'signal' }, ({ payload }) => payload.to === clientId && onSignal(payload))
    .on('broadcast', { event: 'media' }, ({ payload }) => {
      const p = peers.get(payload.from);
      if (p) { p.media = { mic: payload.mic, cam: payload.cam }; updateTile(p.tile, p.media); }
    })
    .on('broadcast', { event: 'chat' }, ({ payload }) => addChat(payload.name, payload.text))
    .on('broadcast', { event: 'end' }, ({ payload }) => endMeeting(payload?.reason || 'The host ended the meeting.'))
    .subscribe(async (status) => {
      if (status === 'SUBSCRIBED') {
        setBanner('');
        await channel.track(me);
        if (!joined) {
          joined = true;
          enterMeeting(name);
          addChat(null, 'You joined. Everyone with the link can join until the slot ends.');
        }
        sendMediaState();
      } else if ((status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') && !ended) {
        if (!joined) {
          sb.removeChannel(channel); channel = null;
          $('l-error').textContent = 'Could not connect to the meeting. Please try again.';
          $('l-join').disabled = false;
        } else setBanner('Connection lost — reconnecting…');
      }
    });
}

const send = (event, payload) => channel?.send({ type: 'broadcast', event, payload: { from: clientId, ...payload } });
const sendSignal = (to, data) => send('signal', { to, name: me.name, isHost: me.isHost, data });
const sendMediaState = () => joined && send('media', { mic: micOn && !!micTrack, cam: !!screenTrack || (camOn && !!camTrack) });

// Make our peer connections match who is in the room.
function presenceList() {
  return Object.entries(channel.presenceState()).map(([id, metas]) => ({ id, ...metas[0] }));
}
function reconcile() {
  if (!channel || ended) return;
  const list = presenceList();
  const ids = new Set(list.map((p) => p.id));
  for (const id of [...peers.keys()]) if (!ids.has(id)) removePeer(id);
  // Earliest joiners first; anyone beyond the size limit is not connected to.
  const ordered = list.sort((a, b) => a.joinedAt - b.joinedAt || a.id.localeCompare(b.id));
  const myIndex = ordered.findIndex((p) => p.id === clientId);
  if (myIndex >= MAX_PEOPLE) {
    ended = true;
    cleanup();
    return showMessage('This meeting is full', `Up to ${MAX_PEOPLE} people can join a meeting.`);
  }
  for (const p of ordered.slice(0, MAX_PEOPLE)) {
    if (p.id === clientId || peers.has(p.id)) continue;
    // The later joiner makes the offer, so two people never offer to each other at once.
    const iAmLater = me.joinedAt > p.joinedAt || (me.joinedAt === p.joinedAt && clientId > p.id);
    createPeer(p.id, p.name, p.isHost, iAmLater);
  }
  if (joined) sendMediaState();
  scheduleElection();
}

function createPeer(id, name, isHost, initiator) {
  removePeer(id);
  const pc = new RTCPeerConnection(ICE);
  const peer = { pc, name, isHost, stream: new MediaStream(), pending: [], media: { mic: true, cam: true } };
  peer.tile = makeTile(name + (isHost ? ' (host)' : ''), false);
  peer.tile.video.srcObject = peer.stream;
  peers.set(id, peer);
  layout();

  pc.onicecandidate = (e) => e.candidate && sendSignal(id, { candidate: e.candidate.toJSON() });
  pc.ontrack = (e) => {
    if (!peer.stream.getTracks().includes(e.track)) peer.stream.addTrack(e.track);
    peer.tile.video.play().catch(() => {});
    recorder?.syncAudio();
  };
  pc.onconnectionstatechange = async () => {
    if (pc.connectionState === 'failed' && initiator) {
      await pc.setLocalDescription(await pc.createOffer({ iceRestart: true }));
      sendSignal(id, { sdp: pc.localDescription.toJSON() });
    }
  };
  if (initiator) {
    pc.addTransceiver('audio', { direction: 'sendrecv' });
    pc.addTransceiver('video', { direction: 'sendrecv' });
    attachSenders(pc);
    (async () => {
      await pc.setLocalDescription(await pc.createOffer());
      sendSignal(id, { sdp: pc.localDescription.toJSON() });
    })();
  }
  return peer;
}

const outgoingTrack = (kind) => (kind === 'audio' ? micTrack : screenTrack || camTrack);
function attachSenders(pc) {
  for (const t of pc.getTransceivers()) {
    if (t.stopped || t.currentDirection === 'stopped') continue;
    t.sender.replaceTrack(outgoingTrack(t.receiver.track.kind)).catch(() => {});
  }
}

async function onSignal({ from, name, isHost, data }) {
  if (!joined || ended) return;
  let peer = peers.get(from);
  // An offer can arrive before our presence list shows the sender.
  if (!peer && data.sdp?.type === 'offer') peer = createPeer(from, name, isHost, false);
  if (!peer) return;
  const { pc } = peer;
  try {
    if (data.sdp) {
      await pc.setRemoteDescription(data.sdp);
      if (data.sdp.type === 'offer') {
        for (const t of pc.getTransceivers()) t.direction = 'sendrecv';
        attachSenders(pc);
        await pc.setLocalDescription(await pc.createAnswer());
        sendSignal(from, { sdp: pc.localDescription.toJSON() });
      }
      for (const c of peer.pending.splice(0)) await pc.addIceCandidate(c).catch(() => {});
    } else if (data.candidate) {
      if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
      else peer.pending.push(data.candidate);
    }
  } catch (err) {
    console.warn('signal error', err);
  }
}

function removePeer(id) {
  const p = peers.get(id);
  if (!p) return;
  p.pc.close();
  p.tile.el.remove();
  peers.delete(id);
  recorder?.syncAudio();
  layout();
}

// ---------- Who records: the host if present, otherwise whoever joined first ----------
let electionTimer;
function scheduleElection() {
  clearTimeout(electionTimer);
  electionTimer = setTimeout(elect, 1500); // let presence settle first
}
function elect() {
  if (!channel || ended || !joined) return;
  const list = presenceList().sort((a, b) => (b.isHost - a.isHost) || a.joinedAt - b.joinedAt || a.id.localeCompare(b.id));
  const iRecord = list[0]?.id === clientId;
  if (iRecord && !recorder) startRecording();
  if (!iRecord && recorder) stopRecording();
}

// ---------- Meeting UI ----------
function makeTile(name, isLocal) {
  const el = document.createElement('div');
  el.className = 'tile' + (isLocal ? ' local' : '');
  el.innerHTML = `<video autoplay playsinline ${isLocal ? 'muted class="mirror"' : ''}></video>
    <div class="avatar hidden"><span></span></div><div class="name"></div><div class="mic-off hidden">🔇</div>`;
  const tile = { el, video: el.querySelector('video'), avatar: el.querySelector('.avatar'), micOff: el.querySelector('.mic-off'), name, media: { mic: true, cam: true } };
  el.querySelector('.name').textContent = name;
  el.querySelector('.avatar span').textContent = (name.trim()[0] || '?').toUpperCase();
  $('videos').appendChild(el);
  return tile;
}
function updateTile(tile, media) {
  tile.media = media;
  tile.avatar.classList.toggle('hidden', media.cam);
  tile.micOff.classList.toggle('hidden', media.mic);
}

function layout() {
  const tiles = [...$('videos').children];
  const n = tiles.length || 1;
  const box = $('videos').getBoundingClientRect();
  const W = box.width - 32, H = box.height - 20, gap = 10;
  let best = { w: 0, cols: 1 };
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const w = Math.min((W - gap * (cols - 1)) / cols, ((H - gap * (rows - 1)) / rows) * (16 / 9));
    if (w > best.w) best = { w, cols };
  }
  $('videos').style.gridTemplateColumns = `repeat(${best.cols}, ${Math.max(120, Math.floor(best.w))}px)`;
}
window.addEventListener('resize', layout);

function enterMeeting(name) {
  clearTimeout(lobbyTimer);
  show('lobby', false); show('message', false);
  show('stage'); show('controls'); show('timer');
  show('rec-ind'); // every meeting is recorded by one participant's browser
  show('c-end', !!info.is_host);
  if (!localTile) {
    localTile = makeTile(name + ' (you)', true);
    $('videos').prepend(localTile.el);
  }
  refreshLocal();
  layout();
  timerTick();
  pollTimer = setInterval(pollRoom, 15000);
}

// Catch a host ending the meeting early (or deleting it) even if a broadcast was missed.
async function pollRoom() {
  try {
    const r = await fetchRoom();
    if (!r) return endMeeting('The host deleted this meeting.');
    // For weekly meetings, a different occurrence means this week's meeting is over.
    if (r.status !== 'live' || r.start_at !== info.start_at) return endMeeting('The host ended the meeting.');
    endAt = r.end_at;
  } catch { /* offline: the local timer still ends the meeting */ }
}

function refreshLocal() {
  const v = screenTrack || camTrack;
  localTile.video.srcObject = v ? new MediaStream([v]) : null;
  localTile.video.classList.toggle('mirror', !screenTrack);
  updateTile(localTile, { mic: micOn && !!micTrack, cam: !!screenTrack || (camOn && !!camTrack) });
  $('c-mic').textContent = micOn && micTrack ? '🎤 Mute' : '🔇 Unmute';
  $('c-mic').classList.toggle('off', !(micOn && micTrack));
  $('c-cam').textContent = camOn && camTrack ? '📷 Stop video' : '📷 Start video';
  $('c-cam').classList.toggle('off', !(camOn && camTrack));
  $('c-screen').textContent = screenTrack ? '🖥 Stop sharing' : '🖥 Share screen';
  $('c-screen').classList.toggle('on', !!screenTrack);
  $('c-screen').classList.toggle('hidden', !navigator.mediaDevices?.getDisplayMedia);
}

function replaceOutgoing(kind) {
  for (const p of peers.values())
    for (const t of p.pc.getTransceivers())
      if (t.receiver.track.kind === kind && !t.stopped) t.sender.replaceTrack(outgoingTrack(kind)).catch(() => {});
}

$('c-mic').onclick = async () => {
  if (!micTrack) {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => null);
    if (!s) return alert('Microphone not available.');
    micTrack = s.getAudioTracks()[0]; micOn = true;
    replaceOutgoing('audio'); recorder?.syncAudio();
  } else {
    micOn = !micOn; micTrack.enabled = micOn;
  }
  refreshLocal(); sendMediaState();
};
$('c-cam').onclick = async () => {
  if (!camTrack) {
    const s = await navigator.mediaDevices.getUserMedia({ video: true }).catch(() => null);
    if (!s) return alert('Camera not available.');
    camTrack = s.getVideoTracks()[0]; camOn = true;
    if (!screenTrack) replaceOutgoing('video');
  } else {
    camOn = !camOn; camTrack.enabled = camOn;
  }
  refreshLocal(); sendMediaState();
};
$('c-screen').onclick = async () => {
  if (screenTrack) return stopScreen();
  const s = await navigator.mediaDevices.getDisplayMedia({ video: true }).catch(() => null);
  if (!s) return;
  screenTrack = s.getVideoTracks()[0];
  screenTrack.onended = stopScreen;
  replaceOutgoing('video'); refreshLocal(); sendMediaState();
};
function stopScreen() {
  if (!screenTrack) return;
  screenTrack.onended = null; screenTrack.stop(); screenTrack = null;
  replaceOutgoing('video'); refreshLocal(); sendMediaState();
}
$('c-chat').onclick = () => { $('chat').classList.toggle('hidden'); $('c-chat').classList.toggle('on'); layout(); $('chat-input').focus(); };
$('c-copy').onclick = async () => {
  await navigator.clipboard.writeText(location.href).catch(() => prompt('Copy this link:', location.href));
  setBanner('Invite link copied', 2000);
};
$('c-leave').onclick = async () => {
  ended = true;
  setBanner('Leaving — saving recording…');
  await stopRecording();
  cleanup();
  showMessage('You left the meeting', now() < endAt ? `It's still open until ${fmtTime(endAt)}.` : 'The meeting time is over.', { rejoin: now() < endAt });
};
$('c-end').onclick = async () => {
  if (!confirm('End this meeting for everyone?')) return;
  const { error } = await sb.from('ms_slots').update({ ended_early_at: new Date().toISOString() }).eq('id', info.id);
  if (error) return alert('Could not end the meeting: ' + error.message);
  await send('end', { reason: 'The host ended the meeting.' });
  endMeeting('You ended the meeting for everyone.');
};
$('chat-form').onsubmit = (e) => {
  e.preventDefault();
  const text = $('chat-input').value.trim().slice(0, 1000);
  if (text) { send('chat', { name: me.name, text }); addChat(me.name, text); }
  $('chat-input').value = '';
};
function addChat(from, text) {
  const d = document.createElement('div');
  d.className = 'msg';
  if (from) { const b = document.createElement('b'); b.textContent = from; d.appendChild(b); d.append(text); }
  else { d.className += ' muted'; d.style.fontSize = '12px'; d.textContent = text; }
  $('msgs').appendChild(d);
  $('msgs').scrollTop = 1e9;
}

let bannerTimer;
function setBanner(text, ms) {
  clearTimeout(bannerTimer);
  $('banner').textContent = text;
  show('banner', !!text);
  if (ms) bannerTimer = setTimeout(() => show('banner', false), ms);
  layout();
}

// ---------- Timer & auto-end ----------
let warned5 = false, warned1 = false;
function timerTick() {
  if (ended) return;
  const left = endAt - now();
  $('timer').textContent = `${fmtDur(left)} left`;
  $('timer').classList.toggle('warn', left <= 5 * 60000 && left > 60000);
  $('timer').classList.toggle('crit', left <= 60000);
  if (left <= 5 * 60000 && left > 60000 && !warned5) { warned5 = true; setBanner('This meeting ends automatically in 5 minutes.', 8000); }
  if (left <= 60000 && !warned1) { warned1 = true; setBanner('This meeting ends automatically in 1 minute.', 10000); }
  if (left <= 0) return endMeeting('This meeting slot has ended.');
  setTimeout(timerTick, 500);
}

let ending = false;
async function endMeeting(reason) {
  if (ending) return;
  ending = true;
  ended = true;
  setBanner('Meeting ending — saving recording…');
  await stopRecording();
  cleanup();
  let body = reason || 'This meeting slot has ended.';
  if (info?.recurring) {
    const next = await fetchRoom().catch(() => null);
    if (next && next.start_at > info.start_at) body += ` This is a weekly meeting: the same link opens again on ${fmtDate(next.start_at)} at ${fmtTime(next.start_at)}.`;
  }
  showMessage('Meeting ended', body, { home: info?.is_host });
}

function cleanup() {
  joined = false;
  clearInterval(pollTimer);
  clearTimeout(electionTimer);
  for (const id of [...peers.keys()]) removePeer(id);
  for (const t of [camTrack, micTrack, screenTrack]) t?.stop();
  if (channel) { channel.untrack().catch(() => {}); sb.removeChannel(channel); channel = null; }
}

// ---------- Recording (runs only in the elected recorder's browser) ----------
class MeetingRecorder {
  constructor(rec) {
    this.rec = rec; // { id, folder }
    this.key = rec.folder.split('/')[1].split('-').slice(1).join('-');
    this.part = 0; this.size = 0;
    this.canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 });
    this.ctx = this.canvas.getContext('2d');
    this.audio = new AudioContext();
    this.dest = this.audio.createMediaStreamDestination();
    this.sources = new Map();
    this.uploads = Promise.resolve();
    this.syncAudio();
    // A worker-driven clock keeps frames coming even if this tab is in the background.
    const src = 'let t=setInterval(()=>postMessage(0),40);onmessage=()=>clearInterval(t);';
    this.ticker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    this.ticker.onmessage = () => this.draw();
    this.draw();

    const stream = new MediaStream([this.canvas.captureStream(25).getVideoTracks()[0], this.dest.stream.getAudioTracks()[0]]);
    const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
    this.mr = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 1_500_000 });
    this.mr.ondataavailable = (e) => {
      if (!e.data.size) return;
      const blob = e.data, n = ++this.part;
      this.uploads = this.uploads.then(() => this.upload(blob, n));
    };
    this.mr.start(10000); // one chunk every 10 seconds
    document.addEventListener('click', this.resume = () => this.audio.resume());
    this.audio.resume().catch(() => {});
  }

  async upload(blob, n) {
    const path = `${this.rec.folder}/${String(n).padStart(6, '0')}.webm`;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const { error } = await sb.storage.from(BUCKET).upload(path, blob, { contentType: 'video/webm', upsert: false });
      if (!error || /exists|duplicate/i.test(error.message)) {
        this.size += blob.size;
        await sb.rpc('ms_recording_progress', { p_id: this.rec.id, p_key: this.key, p_parts: n, p_size: this.size, p_finished: false });
        return;
      }
      console.warn('Recording upload failed, retrying', error.message);
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }

  syncAudio() {
    const streams = [];
    if (micTrack) streams.push(['local', micTrack, new MediaStream([micTrack])]);
    for (const [id, p] of peers) {
      const t = p.stream.getAudioTracks()[0];
      if (t) streams.push([id, t, p.stream]);
    }
    const live = new Set(streams.map(([id]) => id));
    for (const [id, s] of this.sources) if (!live.has(id)) { s.node.disconnect(); this.sources.delete(id); }
    for (const [id, track, stream] of streams) {
      if (this.sources.get(id)?.track === track) continue;
      this.sources.get(id)?.node.disconnect();
      const node = this.audio.createMediaStreamSource(stream);
      node.connect(this.dest);
      this.sources.set(id, { node, track });
    }
  }

  draw() {
    const { ctx, canvas } = this;
    const tiles = [localTile, ...[...peers.values()].map((p) => p.tile)].filter(Boolean);
    ctx.fillStyle = '#0f1218';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const n = tiles.length, pad = 8;
    const cols = Math.ceil(Math.sqrt(n)), rows = Math.ceil(n / cols);
    const cw = (canvas.width - pad * (cols + 1)) / cols, ch = (canvas.height - pad * (rows + 1)) / rows;
    tiles.forEach((t, i) => {
      const r = Math.floor(i / cols), c = i % cols;
      const inRow = r === rows - 1 ? n - r * cols : cols; // center a short last row
      const x = pad + c * (cw + pad) + ((cols - inRow) * (cw + pad)) / 2, y = pad + r * (ch + pad);
      ctx.save();
      ctx.beginPath(); ctx.roundRect(x, y, cw, ch, 10); ctx.clip();
      ctx.fillStyle = '#1f2430'; ctx.fillRect(x, y, cw, ch);
      const v = t.video;
      if (t.media.cam && v.videoWidth) {
        const s = Math.max(cw / v.videoWidth, ch / v.videoHeight);
        const w = v.videoWidth * s, h = v.videoHeight * s;
        if (v.classList.contains('mirror')) {
          ctx.translate(x + cw, y); ctx.scale(-1, 1);
          ctx.drawImage(v, (cw - w) / 2, (ch - h) / 2, w, h);
          ctx.setTransform(1, 0, 0, 1, 0, 0);
        } else ctx.drawImage(v, x + (cw - w) / 2, y + (ch - h) / 2, w, h);
      } else {
        const rad = Math.min(cw, ch) * 0.15;
        ctx.fillStyle = '#4f7cff';
        ctx.beginPath(); ctx.arc(x + cw / 2, y + ch / 2, rad, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#fff'; ctx.font = `bold ${Math.round(rad)}px system-ui`;
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText((t.name.trim()[0] || '?').toUpperCase(), x + cw / 2, y + ch / 2);
      }
      ctx.font = '16px system-ui'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      const label = t.name + (t.media.mic ? '' : ' (muted)');
      const lw = ctx.measureText(label).width + 16;
      ctx.fillStyle = 'rgba(0,0,0,.6)'; ctx.fillRect(x + 8, y + ch - 34, lw, 26);
      ctx.fillStyle = '#fff'; ctx.fillText(label, x + 16, y + ch - 21);
      ctx.restore();
    });
  }

  async stop() {
    if (this.mr.state !== 'inactive') {
      const done = new Promise((r) => this.mr.addEventListener('stop', r, { once: true }));
      this.mr.stop();
      await done;
    }
    this.ticker.terminate();
    document.removeEventListener('click', this.resume);
    await Promise.race([this.uploads, new Promise((r) => setTimeout(r, 15000))]);
    await sb.rpc('ms_recording_progress', { p_id: this.rec.id, p_key: this.key, p_parts: this.part, p_size: this.size, p_finished: true });
    this.audio.close();
  }
}

let startingRecording = false;
async function startRecording() {
  if (recorder || startingRecording || ended) return;
  startingRecording = true;
  try {
    const { data, error } = await sb.rpc('ms_start_recording', { p_code: code, p_name: me.name });
    if (error) throw error;
    if (!ended && joined) recorder = new MeetingRecorder(data);
  } catch (err) {
    console.error('Recording could not start', err);
  } finally {
    startingRecording = false;
  }
}
async function stopRecording() {
  const r = recorder;
  recorder = null;
  if (r) await r.stop().catch((err) => console.warn('stop recording', err));
}

window.addEventListener('beforeunload', (e) => {
  if (joined && !ended) e.preventDefault();
});

init();
