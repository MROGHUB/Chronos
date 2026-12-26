import { createFace } from './modules/clock.js';
import { ntpSample, bestOffset, monotonicNow, zonedParts, inWindow } from './time-engine.js';
import { playChime, unlockAudio, audioLocked } from './audio.js';

const $ = (id) => document.getElementById(id);
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage blocked */ } },
  del: (k) => { try { localStorage.removeItem(k); } catch { /* storage blocked */ } },
};
const slug = decodeURIComponent(location.pathname.split('/').filter(Boolean)[1] || '');
let offset = 0;
let samples = [];
let config = null;
let face = null;
let socket = null;
let retry = 1000;
let offlineSince = null;
let wakeLock = null;
let identifyTimer = null;
const now = () => monotonicNow() + offset;

// ---- Pairing ----
async function pair() {
  $('pairing').hidden = false;
  try {
    const res = await fetch('/api/pair/request', { method: 'POST' });
    if (!res.ok) throw new Error('pairing unavailable');
    const { pairingId, secret, code, qr } = await res.json();
    $('pair-code').textContent = code;
    $('pair-qr').src = qr;
    const poll = setInterval(async () => {
      try {
        const status = await (await fetch('/api/pair/status', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pairingId, secret }) })).json();
        if (status.status === 'claimed') {
          store.set('chronos.slug', status.slug);
          location.replace(`/display/${status.slug}`);
        } else if (status.status === 'expired') {
          clearInterval(poll);
          pair();
        }
      } catch { /* keep polling through restarts */ }
    }, 3000);
  } catch {
    $('pair-help').textContent = 'Server unreachable. Retrying…';
    setTimeout(pair, 10000);
  }
}

// ---- Rendering ----
function apply(next) {
  config = next;
  store.set(`chronos.config.${slug}`, JSON.stringify(next));
  const p = config.profile;
  document.title = `${config.name} · Chronos`;
  face = createFace($('screen'), config);
  const stage = $('stage');
  stage.style.setProperty('--rotation', `${p.rotation}deg`);
  stage.classList.toggle('sideways', p.rotation === 90 || p.rotation === 270);
  $('blackout').hidden = !config.blackout;
  if (!p.pixelShift) $('shift').style.transform = '';
  face.update(now());
  overlays();
  requestWakeLock();
  $('sound-unlock').hidden = !(['device', 'both'].includes(p.audio) && audioLocked());
}

function overlays() {
  if (!config) return;
  const at = now();
  const banner = config.banner && config.banner.expiresAt > at ? config.banner.text : '';
  $('banner').hidden = !banner;
  if ($('banner').textContent !== banner) $('banner').textContent = banner;

  const t = zonedParts(at, config.profile.timeZone || undefined);
  const hhmm = `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;
  const dim = config.dim;
  $('dim').style.opacity = dim?.enabled && inWindow(hhmm, dim.start, dim.end) ? String(dim.level) : '0';

  const down = offlineSince && Date.now() - offlineSince > 5000;
  const node = $('offline');
  node.hidden = !down;
  const fallback = config.profile.offlineFallback;
  node.classList.toggle('full', Boolean(down) && fallback !== 'continue');
  node.textContent = fallback === 'black' && down ? '' : 'Reconnecting…';
}

async function requestWakeLock() {
  if (!config?.profile.wakeLock) {
    await wakeLock?.release().catch(() => {});
    wakeLock = null;
    return;
  }
  if (wakeLock || !navigator.wakeLock || document.visibilityState !== 'visible') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { /* needs HTTPS and a visible page */ }
}

function pixelShift() {
  if (!config?.profile.pixelShift) return;
  const step = Math.floor(Date.now() / 60000) % 8;
  const [x, y] = [[0, 0], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1]][step];
  $('shift').style.transform = `translate(${x * 6}px, ${y * 6}px)`;
}

// ---- Connection ----
function forget() {
  store.del('chronos.slug');
  store.del(`chronos.config.${slug}`);
  location.replace('/display');
}

function send(msg) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}

function sync() {
  samples = [];
  for (let i = 0; i < 6; i += 1) setTimeout(() => send({ type: 'time', t0: monotonicNow() }), i * 250);
}

const viewport = () => send({ type: 'hello', viewport: `${window.innerWidth}x${window.innerHeight}` });

function onMessage(event) {
  const msg = JSON.parse(event.data);
  if (msg.type === 'time') {
    samples.push(ntpSample(msg.t0, msg.t1, msg.t2, monotonicNow()));
    offset = bestOffset(samples);
  } else if (msg.type === 'config') apply(msg.config);
  else if (msg.type === 'reload') location.reload();
  else if (msg.type === 'ring' && msg.play) playChime(msg);
  else if (msg.type === 'identify') {
    const node = $('identify');
    node.textContent = config?.name || slug;
    node.hidden = false;
    clearTimeout(identifyTimer);
    identifyTimer = setTimeout(() => { node.hidden = true; }, msg.seconds * 1000);
  }
}

function connect() {
  socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?display=${encodeURIComponent(slug)}`);
  socket.addEventListener('open', () => {
    retry = 1000;
    offlineSince = null;
    overlays();
    sync();
    viewport();
  });
  socket.addEventListener('message', onMessage);
  socket.addEventListener('close', async (event) => {
    offlineSince ||= Date.now();
    if (event.code === 4004) return forget();
    try {
      // Distinguish a deleted display from a server that is temporarily down.
      const res = await fetch(`/api/display/${encodeURIComponent(slug)}`, { cache: 'no-store' });
      if (res.status === 404) return forget();
    } catch { /* offline */ }
    setTimeout(connect, retry + Math.random() * 500);
    retry = Math.min(retry * 2, 30000);
  });
}

function main() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  if (!slug) {
    const known = store.get('chronos.slug');
    if (known) location.replace(`/display/${known}`);
    else pair();
    return;
  }
  store.set('chronos.slug', slug);
  try {
    const cached = JSON.parse(store.get(`chronos.config.${slug}`));
    if (cached) apply(cached);
  } catch { /* ignore a damaged cache */ }
  connect();

  const frame = () => {
    face?.update(now());
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  setInterval(overlays, 1000);
  setInterval(pixelShift, 15000);
  setInterval(sync, 5 * 60000);
  window.addEventListener('resize', viewport);
  document.addEventListener('visibilitychange', requestWakeLock);
  document.addEventListener('click', async () => {
    await unlockAudio();
    $('sound-unlock').hidden = true;
    requestWakeLock();
  });
}

main();
