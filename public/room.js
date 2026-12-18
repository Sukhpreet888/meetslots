// Meeting room: lobby, WebRTC mesh calls, timer/auto-end, and recording for the elected recorder.
const $ = (id) => document.getElementById(id);
const code = decodeURIComponent(location.pathname.split('/').pop());
let ICE = { iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }] }; // replaced by /api/ice on load
const show = (id, on = true) => $(id).classList.toggle('hidden', !on);
const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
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
let socket = null, joined = false, ended = false, endAt = 0, recorder = null, localTile = null;
const peers = new Map(); // id -> { pc, name, isHost, stream, tile, pending: [], media: {mic, cam} }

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

// ---------- Lobby ----------
async function init() {
  try {
    const res = await fetch(`/api/room/${encodeURIComponent(code)}`);
    info = await res.json();
    if (!res.ok) return showMessage('Meeting not found', info.error || 'Check the link and try again.');
  } catch {
    return showMessage('Can’t reach the server', 'Check your connection and reload.');
  }
  clockOffset = info.server_now - Date.now();
  endAt = info.end_at;
  ICE = await fetch('/api/ice').then((r) => r.json()).catch(() => ICE);
  document.title = `${info.title} · MeetSlots`;
  $('r-title').textContent = info.title;
  $('r-time').textContent = `${fmtTime(info.start_at)} – ${fmtTime(info.end_at)}`;
  if (now() >= info.end_at) return showMessage('This meeting has ended', `It was scheduled for ${new Date(info.start_at).toLocaleString()} – ${fmtTime(info.end_at)}.`, { home: info.is_host });

  $('l-title').textContent = info.title;
  $('l-host').textContent = `Hosted by ${info.host_name} · ${new Date(info.start_at).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })}, ${fmtTime(info.start_at)} – ${fmtTime(info.end_at)}`;
  $('l-end').textContent = fmtTime(info.end_at);
  $('l-name').value = info.my_name || localStorage.getItem('meet-name') || '';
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

// ---------- Joining & signaling ----------
function join() {
  if (joined || ended) return;
  const name = $('l-name').value.trim() || 'Guest';
  localStorage.setItem('meet-name', name);
  $('l-join').disabled = true;
  $('l-error').textContent = '';
  if (!socket) setupSocket();
  socket.emit('join', { code, name }, (res) => {
    if (res.error === 'not-started') { info.start_at = res.start_at; $('l-join').disabled = false; return lobbyTick(); }
    if (res.error) { $('l-error').textContent = res.error; $('l-join').disabled = false; return; }
    joined = true;
    clockOffset = res.server_now - Date.now();
    endAt = res.end_at;
    enterMeeting(name, res);
    for (const p of res.peers) createPeer(p.id, p.name, p.isHost, true);
    sendMediaState();
  });
}

function setupSocket() {
  socket = io({ reconnectionDelayMax: 3000 });
  socket.on('peer:joined', ({ id, name, isHost }) => {
    createPeer(id, name, isHost, false);
    sendMediaState();
    addChat(null, `${name} joined`);
  });
  socket.on('peer:left', ({ id }) => {
    const p = peers.get(id);
    if (p) addChat(null, `${p.name} left`);
    removePeer(id);
  });
  socket.on('peer:media', ({ id, mic, cam }) => {
    const p = peers.get(id);
    if (!p) return;
    p.media = { mic, cam };
    updateTile(p.tile, p.media);
  });
  socket.on('signal', onSignal);
  socket.on('chat', ({ from, text }) => addChat(from, text));
  socket.on('recording:start', ({ recId }) => startRecording(recId));
  socket.on('recording:stop', () => stopRecording());
  socket.on('recording:status', ({ recording }) => show('rec-ind', recording && joined));
  socket.on('meeting:ended', ({ reason }) => endMeeting(reason));
  socket.on('disconnect', (reason) => {
    if (ended || !joined) return;
    stopRecording();
    if (reason === 'io server disconnect') return endMeeting('This meeting has ended.');
    setBanner('Connection lost — reconnecting…');
  });
  socket.io.on('reconnect', () => {
    if (ended || !joined) return;
    // Rejoin as a fresh participant.
    for (const id of [...peers.keys()]) removePeer(id);
    joined = false;
    show('stage', false); show('controls', false);
    setBanner('');
    join();
  });
}

function createPeer(id, name, isHost, initiator) {
  removePeer(id);
  const pc = new RTCPeerConnection(ICE);
  const peer = { pc, name, isHost, stream: new MediaStream(), pending: [], media: { mic: true, cam: true } };
  peer.tile = makeTile(name + (isHost ? ' (host)' : ''), false);
  peer.tile.video.srcObject = peer.stream;
  peers.set(id, peer);
  layout();

  pc.onicecandidate = (e) => e.candidate && socket.emit('signal', { to: id, data: { candidate: e.candidate } });
  pc.ontrack = (e) => {
    if (!peer.stream.getTracks().includes(e.track)) peer.stream.addTrack(e.track);
    peer.tile.video.play().catch(() => {});
    recorder?.syncAudio();
  };
  pc.onconnectionstatechange = async () => {
    if (pc.connectionState === 'failed' && initiator) {
      const offer = await pc.createOffer({ iceRestart: true });
      await pc.setLocalDescription(offer);
      socket.emit('signal', { to: id, data: { sdp: pc.localDescription } });
    }
  };
  if (initiator) {
    pc.addTransceiver('audio', { direction: 'sendrecv' });
    pc.addTransceiver('video', { direction: 'sendrecv' });
    attachSenders(pc);
    (async () => {
      await pc.setLocalDescription(await pc.createOffer());
      socket.emit('signal', { to: id, data: { sdp: pc.localDescription } });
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

async function onSignal({ from, data }) {
  const peer = peers.get(from);
  if (!peer) return;
  const { pc } = peer;
  try {
    if (data.sdp) {
      await pc.setRemoteDescription(data.sdp);
      if (data.sdp.type === 'offer') {
        for (const t of pc.getTransceivers()) t.direction = 'sendrecv';
        attachSenders(pc);
        await pc.setLocalDescription(await pc.createAnswer());
        socket.emit('signal', { to: from, data: { sdp: pc.localDescription } });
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

const sendMediaState = () => socket?.emit('media:state', { mic: micOn && !!micTrack, cam: !!screenTrack || (camOn && !!camTrack) });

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

function enterMeeting(name, res) {
  clearTimeout(lobbyTimer);
  show('lobby', false); show('message', false);
  show('stage'); show('controls'); show('timer');
  show('rec-ind', res.recording);
  show('c-end', res.isHost);
  if (!localTile) {
    localTile = makeTile(name + ' (you)', true);
    $('videos').prepend(localTile.el);
  }
  refreshLocal();
  layout();
  timerTick();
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
  await stopRecording();
  cleanup();
  showMessage('You left the meeting', `It's still open until ${fmtTime(endAt)}.`, { rejoin: now() < endAt });
};
$('c-end').onclick = async () => {
  if (!confirm('End this meeting for everyone?')) return;
  await fetch(`/api/slots/${info.id}/end`, { method: 'POST' });
};
$('chat-form').onsubmit = (e) => {
  e.preventDefault();
  const text = $('chat-input').value.trim();
  if (text) socket.emit('chat', text);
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
  if (left < -10000) return endMeeting('This meeting slot has ended.'); // fallback if the server message was missed
  setTimeout(timerTick, 500);
}

async function endMeeting(reason) {
  if (ended && !joined) return;
  ended = true;
  setBanner('Meeting ending — saving recording…');
  await stopRecording();
  cleanup();
  showMessage('Meeting ended', reason || 'This meeting slot has ended.', { home: info?.is_host });
}

function cleanup() {
  joined = false;
  for (const id of [...peers.keys()]) removePeer(id);
  for (const t of [camTrack, micTrack, screenTrack]) t?.stop();
  socket?.disconnect();
}

// ---------- Recording (runs only in the browser the server picks as recorder) ----------
class MeetingRecorder {
  constructor(recId) {
    this.recId = recId;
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
    this.rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 1_500_000 });
    this.rec.ondataavailable = (e) => {
      if (!e.data.size) return;
      this.uploads = this.uploads.then(async () => {
        const data = await e.data.arrayBuffer();
        await new Promise((r) => socket.timeout(10000).emit('recording:chunk', { recId: this.recId, data }, r));
      });
    };
    this.rec.start(3000);
    document.addEventListener('click', this.resume = () => this.audio.resume());
    this.audio.resume().catch(() => {});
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
    if (this.rec.state !== 'inactive') {
      const done = new Promise((r) => this.rec.addEventListener('stop', r, { once: true }));
      this.rec.stop();
      await done;
    }
    this.ticker.terminate();
    document.removeEventListener('click', this.resume);
    await Promise.race([this.uploads, new Promise((r) => setTimeout(r, 5000))]);
    this.audio.close();
  }
}

function startRecording(recId) {
  if (recorder?.recId === recId) return;
  stopRecording();
  try {
    recorder = new MeetingRecorder(recId);
  } catch (err) {
    console.error('Recording could not start', err);
  }
}
async function stopRecording() {
  const r = recorder;
  recorder = null;
  if (r) await r.stop().catch(() => {});
}

window.addEventListener('beforeunload', (e) => {
  if (joined && !ended) e.preventDefault();
});

init();
