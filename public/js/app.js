import { h, announce, toast, guard, openModal } from './ui.js';
import { state, update, subscribe, now, setServerOffset, DEFAULTS } from './state.js';
import { ntpSample, bestOffset, monotonicNow, zonedParts, formatDuration, isoWeek } from './time-engine.js';
import { playChime } from './audio.js';
import { createFace, timeText, zoneLabel } from './modules/clock.js';
import { createStopwatch } from './modules/stopwatch.js';
import { createTimers } from './modules/timer.js';
import { profileForm, LOCAL_FIELDS, zoneList } from './modules/customizer.js';
import { createCast, openPip, openPopout } from './modules/cast.js';
import { createAdmin } from './modules/admin.js';
import { createDashboard } from './modules/dashboard.js';

const $ = (id) => document.getElementById(id);
const SECTIONS = ['dashboard', 'clock', 'stopwatch', 'timers', 'world', 'customize', 'cast', 'admin'];
// Views that are tabs of the admin module.
const ADMIN_VIEWS = { devices: 'displays', schedules: 'schedules', backups: 'backup', admin: 'workspace' };
const VIEWS = [...SECTIONS, ...Object.keys(ADMIN_VIEWS)];
let view = 'dashboard';
let dashboard = null;
let meta = null;
let syncDelay = 0;
let lastStatus = null;
let face = null;
let admin = null;
let scrubMinutes = 0;

// ---- Clock and alarms ----
const faceHost = h('div', { class: 'fullscreen-face' });
function rebuildFace() {
  face = createFace(faceHost, { profile: { ...state.profile, mode: 'clock', zones: state.zones, timeZone: '' }, clocks: {} });
  face.update(now());
}
const alarmList = h('ul');
const alarmTime = h('input', { type: 'time', required: true, 'aria-label': 'Alarm time' });
const alarmLabel = h('input', { placeholder: 'Label', maxlength: 60, 'aria-label': 'Alarm label' });
const alarmDays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => ({ name: d, box: h('input', { type: 'checkbox' }) }));
function renderAlarms() {
  alarmList.replaceChildren(...state.alarms.map((a, i) => h('li', {},
    `${a.time} ${a.label} (${a.days.length ? a.days.map((d) => alarmDays[d].name).join(' ') : 'daily'}) `,
    h('button', { text: 'Delete', onclick: () => update((st) => st.alarms.splice(i, 1)) }))));
}
const fired = new Set();
function checkAlarms() {
  const t = zonedParts(now());
  const hhmm = `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;
  for (const [i, a] of state.alarms.entries()) {
    const key = `${i}|${t.year}-${t.month}-${t.day} ${hhmm}`;
    if (a.time !== hhmm || (a.days.length && !a.days.includes(t.weekday)) || fired.has(key)) continue;
    fired.add(key);
    if (!state.muted) playChime();
    toast(`Alarm: ${a.label || a.time}`);
    announce(`Alarm ${a.label || a.time}`);
  }
}

function buildClockView() {
  $('view-clock').replaceChildren(
    faceHost,
    h('div', { class: 'row' },
      h('button', { text: 'Fullscreen (F)', onclick: fullscreen }),
      h('button', { text: 'Picture-in-Picture', onclick: guard(openPip) }),
      h('button', { text: 'Pop out', onclick: openPopout })),
    h('article', { class: 'card' }, h('h3', { text: 'Recurring alarms (this browser)' }),
      h('form', {
        class: 'row', onsubmit: (e) => {
          e.preventDefault();
          update((st) => st.alarms.push({ time: alarmTime.value, label: alarmLabel.value, days: alarmDays.flatMap((d, i) => (d.box.checked ? [i] : [])) }));
        },
      }, alarmTime, alarmLabel, alarmDays.map((d) => h('label', {}, d.box, ` ${d.name}`)), h('button', { type: 'submit', text: 'Add alarm' })),
      alarmList),
  );
}
async function fullscreen() {
  if (document.fullscreenElement) await document.exitFullscreen();
  else await (view === 'clock' ? faceHost : document.documentElement).requestFullscreen?.();
}

// ---- World clocks and meeting scrubber ----
const worldRows = h('tbody');
const scrubLabel = h('strong');
function renderWorld() {
  const at = now() + scrubMinutes * 60000;
  const local = zonedParts(at);
  scrubLabel.textContent = scrubMinutes ? `${scrubMinutes > 0 ? '+' : '-'}${formatDuration(Math.abs(scrubMinutes) * 60000, { forceHours: true })} from now` : 'Now';
  worldRows.replaceChildren(...state.zones.map((zone, i) => {
    const t = zonedParts(at, zone);
    const diff = Math.round((Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute) - Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute)) / 60000) / 60;
    const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: zone }).format(at);
    const working = t.hour >= 9 && t.hour < 17 && t.weekday > 0 && t.weekday < 6;
    return h('tr', {}, h('th', { text: zoneLabel(zone) }), h('td', { text: timeText(t, { ...state.profile, showMs: false }) + (state.profile.hour12 ? (t.hour < 12 ? ' AM' : ' PM') : '') }),
      h('td', { text: day }), h('td', { text: `${diff >= 0 ? '+' : ''}${diff}h` }), h('td', { text: working ? 'Working hours' : 'Off hours' }),
      h('td', {}, h('button', { text: 'Remove', onclick: () => update((st) => st.zones.splice(i, 1)) })));
  }));
}
function buildWorldView() {
  const input = h('input', { list: zoneList(), placeholder: 'Europe/Paris', 'aria-label': 'IANA time zone' });
  $('view-world').replaceChildren(
    h('h2', { text: 'World clocks' }),
    h('form', {
      class: 'row', onsubmit: guard(() => {
        const zone = input.value.trim();
        try { zonedParts(0, zone); } catch { throw new Error('Unknown time zone'); }
        if (zone && !state.zones.includes(zone)) update((st) => st.zones.push(zone));
        input.value = '';
      }),
    }, input, h('button', { type: 'submit', text: 'Add zone' })),
    h('div', { class: 'row' }, h('label', {}, 'Meeting planner ', h('input', {
      type: 'range', min: -1440, max: 2880, step: 15, value: 0, oninput: (e) => { scrubMinutes = Number(e.target.value); renderWorld(); },
    })), scrubLabel),
    h('div', { class: 'scroll' }, h('table', {}, worldRows)),
  );
}

// ---- Customize ----
function buildCustomize() {
  const form = profileForm(LOCAL_FIELDS, state.profile, { onChange: (key, value) => update((st) => { st.profile[key] = value; }) });
  const theme = h('select', { value: state.theme, onchange: (e) => update((st) => { st.theme = e.target.value; }) },
    [['midnight', 'Midnight'], ['daylight', 'Daylight'], ['studio', 'Studio'], ['contrast', 'High contrast (AAA)']].map(([v, t]) => h('option', { value: v, text: t })));
  theme.value = state.theme;
  const muted = h('input', { type: 'checkbox', checked: state.muted ? true : null, onchange: (e) => update((st) => { st.muted = e.target.checked; }) });
  $('view-customize').replaceChildren(
    h('h2', { text: 'Customize this browser' }),
    h('div', { class: 'row' }, h('label', {}, 'App theme ', theme), h('label', {}, muted, ' Mute sounds')),
    form.node,
    h('div', { class: 'row' }, h('button', {
      text: 'Restore defaults', onclick: () => { update((st) => Object.assign(st, { profile: DEFAULTS().profile, theme: 'midnight' })); buildCustomize(); },
    })),
  );
}

// ---- Navigation, shortcuts, palette ----
function show(name) {
  view = VIEWS.includes(name) ? name : 'dashboard';
  const section = ADMIN_VIEWS[view] ? 'admin' : view;
  for (const id of SECTIONS) $(`view-${id}`).hidden = id !== section;
  for (const b of document.querySelectorAll('#nav button')) {
    if (b.dataset.view === view) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  if (location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
  if (ADMIN_VIEWS[view]) admin.refresh(ADMIN_VIEWS[view]);
  if (view === 'dashboard') dashboard.refresh().then(syncChrome);
}

const stopwatch = createStopwatch($('view-stopwatch'));
const timers = createTimers($('view-timers'));
const activeTool = () => (view === 'timers' ? timers : view === 'stopwatch' ? stopwatch : null);

const COMMANDS = [
  ['Show clock (1)', () => show('clock')], ['Show stopwatch (2)', () => show('stopwatch')], ['Show timers (3)', () => show('timers')],
  ['World clocks', () => show('world')], ['Customize (C)', () => show('customize')], ['Cast and second screens', () => show('cast')],
  ['Dashboard', () => show('dashboard')], ['Devices and casts', () => show('devices')], ['Schedules', () => show('schedules')],
  ['AppData and backups', () => show('backups')], ['Admin console', () => show('admin')], ['Start or pause stopwatch', () => { show('stopwatch'); stopwatch.toggle(); }],
  ['Toggle fullscreen (F)', () => fullscreen()], ['Toggle seconds (S)', () => update((st) => { st.profile.showSeconds = !st.profile.showSeconds; })],
  ['Toggle 12/24 hour', () => update((st) => { st.profile.hour12 = !st.profile.hour12; })], ['Open pop-out window', openPopout],
];
function setupPalette() {
  const dialog = $('palette');
  const input = $('palette-input');
  const list = $('palette-list');
  let matches = [];
  let selected = 0;
  const run = (i) => { dialog.close(); matches[i]?.[1](); };
  const render = () => {
    matches = COMMANDS.filter(([label]) => label.toLowerCase().includes(input.value.toLowerCase()));
    selected = Math.min(selected, Math.max(0, matches.length - 1));
    list.replaceChildren(...matches.map(([label], i) => h('li', { role: 'option', 'aria-selected': String(i === selected), text: label, onclick: () => run(i) })));
  };
  const open = () => { input.value = ''; selected = 0; render(); dialog.showModal(); input.focus(); };
  input.addEventListener('input', render);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      selected = (selected + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % (matches.length || 1);
      render();
    } else if (e.key === 'Enter') { e.preventDefault(); run(selected); }
  });
  $('palette-button').addEventListener('click', open);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); if (!dialog.open) open(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || document.querySelector('dialog[open]')) return;
    if (e.target.closest?.('input, textarea, select, [contenteditable]')) return;
    const key = e.key.toLowerCase();
    if (key === ' ' && !e.target.closest?.('button')) { e.preventDefault(); activeTool()?.toggle(); }
    else if (key === 'l' && view === 'stopwatch') stopwatch.lap();
    else if (key === 'r') activeTool()?.reset();
    else if (key === 'f') fullscreen();
    else if (key === 'c') show('customize');
    else if (key === 's') update((st) => { st.profile.showSeconds = !st.profile.showSeconds; });
    else if (key === '1') show('clock');
    else if (key === '2') show('stopwatch');
    else if (key === '3') show('timers');
  });
}

// ---- Header and status bar ----
function syncChrome(status) {
  const session = admin.session();
  const picker = $('workspace');
  picker.hidden = !session;
  if (session) {
    picker.replaceChildren(...session.workspaces.map((w) => h('option', { value: w.id, text: w.name })));
    picker.value = session.tenantId;
  }
  $('account').textContent = session ? `${session.user.role} · Sign out` : 'Sign in';
  $('account').hidden = !meta;
  $('alerts').hidden = !session?.canAdmin;
  $('version').textContent = meta ? `v${meta.version}` : '';
  $('device-count').textContent = session && dashboard.deviceCount() ? `(${dashboard.deviceCount()})` : '';
  if (session) status ||= lastStatus;
  $('header-host').textContent = meta ? `${status ? (status.healthy ? '/appdata mounted OK' : '/appdata write failed') : 'Server'} · Host: ${location.host}` : 'Static copy';
  if (status) lastStatus = status;
  status = session ? status || lastStatus : null;
  if (status) {
    $('server-detail').textContent = `${status.clients} client(s) connected · Sync delay ${syncDelay.toFixed(1)}ms`;
    $('statusbar').textContent = [
      `Storage: /appdata ${(status.storageBytes / 1048576).toFixed(1)} MB`,
      `Last snapshot: ${status.lastBackup ? new Date(status.lastBackup).toLocaleString() : 'none yet'}`,
      `WebSockets: ${status.clients} client(s)`, `Node.js ${status.node}`, `CPU: ${status.cpu}%`, `RAM: ${Math.round(status.rss / 1048576)}MB`,
    ].join('  ·  ');
  } else if (meta) {
    $('server-detail').textContent = `Sync delay ${syncDelay.toFixed(1)}ms`;
    $('statusbar').textContent = 'Connected. Sign in to see system status.';
  }
}

function headerClock() {
  const at = now();
  const t = zonedParts(at);
  const local = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short' }).format(at);
  $('header-time').textContent = `${new Date(at).toISOString().slice(11, 19)} UTC · ${local} · Week ${isoWeek(t.year, t.month, t.day)}`;
}

async function showActivity() {
  const { entries } = await admin.api('audit');
  openModal('Recent activity', h('ul', {}, entries.slice(0, 25).map((e) => h('li', { text: `${new Date(e.ts).toLocaleString()} · ${e.actor} · ${e.action}` }))));
}

/** Uses server time when a server exists; static hosting stays in local mode. */
async function detectServer() {
  try {
    const samples = [];
    const response = await fetch('api/meta', { cache: 'no-store' });
    if (!response.ok) return null;
    const info = await response.json();
    for (let i = 0; i < 5; i += 1) {
      const t0 = monotonicNow();
      const { t1, t2 } = await (await fetch('api/time', { cache: 'no-store' })).json();
      samples.push(ntpSample(t0, t1, t2, monotonicNow()));
    }
    setServerOffset(bestOffset(samples));
    syncDelay = Math.min(...samples.map((x) => x.delay));
    return info;
  } catch {
    return null;
  }
}

async function main() {
  buildClockView();
  buildWorldView();
  buildCustomize();
  createCast($('view-cast'));
  admin = createAdmin($('view-admin'), { onSession: () => syncChrome() });
  dashboard = createDashboard($('view-dashboard'), admin, { go: show });
  $('workspace').addEventListener('change', guard(async (e) => {
    await admin.setWorkspace(e.target.value);
    syncChrome(await dashboard.refresh());
  }));
  $('account').addEventListener('click', guard(async () => {
    if (!admin.session()) return show('admin');
    await admin.signOut();
    syncChrome(await dashboard.refresh());
  }));
  $('alerts').addEventListener('click', guard(showActivity));
  subscribe(() => {
    document.documentElement.dataset.theme = state.theme;
    rebuildFace();
    renderAlarms();
    renderWorld();
  });
  document.documentElement.dataset.theme = state.theme;
  rebuildFace();
  renderAlarms();
  renderWorld();
  setupPalette();
  for (const b of document.querySelectorAll('#nav button')) b.addEventListener('click', () => show(b.dataset.view));
  window.addEventListener('hashchange', () => show(location.hash.slice(1)));

  const params = new URLSearchParams(location.search);
  if (params.has('popout')) for (const id of ['.topbar', '#nav', '#statusbar']) document.querySelector(id).hidden = true;

  const frame = () => {
    if (view === 'clock') face.update(now());
    else if (view === 'stopwatch') stopwatch.tick();
    else if (view === 'dashboard') dashboard.tick();
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  let lastSecond = 0;
  setInterval(() => {
    timers.background();
    timers.tick();
    checkAlarms();
    const second = Math.floor(now() / 1000);
    if (second !== lastSecond && view === 'world') renderWorld();
    if (second !== lastSecond) headerClock();
    lastSecond = second;
  }, 200);
  setInterval(async () => {
    if (view === 'dashboard' && !document.hidden && !document.querySelector('dialog[open]')) syncChrome(await dashboard.refresh());
  }, 5000);

  meta = await detectServer();
  admin.setServer(meta, params.get('claim'));
  if (meta) {
    $('mode-badge').textContent = '● SERVER ONLINE (WebSocket Hub)';
    $('server-pill').className = 'server-pill';
    $('brand-name').textContent = meta.name;
    // Restore an existing session before the first view renders.
    await admin.refresh();
  }
  show(location.hash.slice(1) || (params.has('claim') ? 'devices' : 'dashboard'));
  syncChrome(await dashboard.refresh());
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

main();
