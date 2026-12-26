// Overview screen: stat tiles, master timekeeper, live stopwatch and display tiles.
// Signed in, the master timer lives on the server; otherwise it runs in this browser.
import { h, s, guard, toast, openModal, field, download } from '../ui.js';
import { state, update, subscribe, now } from '../state.js';
import { createFace } from './clock.js';
import { showQr } from './cast.js';
import { applyClockAction, createSharedClock, elapsedMs, remainingMs, formatDuration, lapStats } from '../time-engine.js';

const CIRC = 2 * Math.PI * 88;
const PRESETS = [1, 5, 10, 15].map((m) => [`${m}m`, [{ label: `${m} minute`, seconds: m * 60 }]]).concat([
  ['25m Pomodoro', [1, 2, 3, 4].flatMap((i) => [{ label: 'Work', seconds: 1500 }, { label: i === 4 ? 'Long break' : 'Short break', seconds: i === 4 ? 900 : 300 }])],
  ['45m', [{ label: '45 minute', seconds: 2700 }]],
  ['60m', [{ label: '60 minute', seconds: 3600 }]],
]);
const localDefault = () => ({ ...createSharedClock('timer', 1500000), steps: [{ label: 'Work', seconds: 1500 }], index: 0 });
const hms = (ms) => formatDuration(ms, { forceHours: true });
const hundredths = (ms) => `.${String(Math.floor((Math.abs(ms) % 1000) / 10)).padStart(2, '0')}`;
const clockTime = (ms) => `${formatDuration(ms, { showMs: true, forceHours: true }).slice(0, -1)}`;

export function createDashboard(root, admin, { go }) {
  let master = null;
  let broadcast = false;
  let devices = [];
  let faces = [];
  let loading = false;
  const server = () => admin.session();
  const current = () => (server() ? master : state.master) || localDefault();

  // ---- Master controller ----
  async function act(action, steps) {
    if (server()) {
      const result = await admin.api(`master/${action}`, { method: 'POST', body: steps ? { steps } : {} });
      master = result.clock;
    } else {
      update((st) => {
        const clock = st.master || localDefault();
        if (action === 'load') st.master = { ...createSharedClock('timer', steps[0].seconds * 1000), steps, index: 0 };
        else if (action === 'reset') st.master = { ...createSharedClock('timer', clock.steps[0].seconds * 1000), steps: clock.steps, index: 0 };
        else st.master = applyClockAction(clock, action, now());
      });
    }
    render();
  }

  const progress = s('circle', { class: 'progress', cx: 100, cy: 100, r: 88, 'stroke-dasharray': CIRC });
  const ringText = s('text', { x: 100, y: 100 });
  const ring = s('svg', { class: 'master-ring', viewBox: '0 0 200 200', role: 'timer', 'aria-label': 'Master timer' },
    s('circle', { class: 'track', cx: 100, cy: 100, r: 88 }), progress, ringText);
  const big = h('span');
  const fraction = h('small');
  const phase = h('p', { class: 'muted caps' });
  const chip = h('span', { class: 'chip caps' });
  const live = h('span', { class: 'badge' });
  const chain = h('ol', { class: 'chain' });
  const pauseButton = h('button', { class: 'solid cyan', text: '❚❚ PAUSE', onclick: guard(() => act('pause')) });
  const startButton = h('button', { class: 'solid green', onclick: guard(() => act('start')) });
  const broadcastButton = h('button', {
    class: 'solid orange', onclick: guard(async () => {
      if (!server()) return go('admin');
      const result = await admin.api('master/broadcast', { method: 'POST', body: { enabled: !broadcast } });
      broadcast = result.broadcast;
      toast(broadcast ? 'Every display now shows the master timer' : 'Displays returned to their own profiles');
      render();
    }),
  });

  function customTimer() {
    const label = h('input', { value: 'Custom', maxlength: 30 });
    const minutes = h('input', { type: 'number', min: 0, max: 5999, value: 20 });
    const seconds = h('input', { type: 'number', min: 0, max: 59, value: 0 });
    const dialog = openModal('Custom master timer', h('form', {
      class: 'form', onsubmit: guard(async () => {
        const total = Number(minutes.value) * 60 + Number(seconds.value);
        if (total < 1) throw new Error('Enter a duration');
        await act('load', [{ label: label.value || 'Custom', seconds: total }]);
        dialog.close();
      }),
    }, field('Label', label), field('Minutes', minutes), field('Seconds', seconds), h('button', { class: 'primary', type: 'submit', text: 'Load' })));
  }

  const controller = h('article', { class: 'card controller' },
    h('div', { class: 'row' }, h('h2', { class: 'caps', text: 'Master timekeeper & broadcast controller' }), live),
    h('div', { class: 'controller-body' }, ring,
      h('div', { class: 'controller-main' },
        h('div', { class: 'mono-time' }, big, fraction), phase, chip,
        h('div', { class: 'row controls' }, pauseButton, startButton,
          h('button', { text: '↻ RESET', onclick: guard(() => act('reset')) }),
          h('button', { text: '+ LAP', onclick: guard(() => act('lap')) }), broadcastButton),
        h('div', { class: 'row presets' }, PRESETS.map(([label, steps]) => h('button', { text: label, onclick: guard(() => act('load', steps)) })),
          h('button', { text: '+ Custom', onclick: customTimer })),
        chain)));

  // ---- Stopwatch panel ----
  const swTime = h('span');
  const swFraction = h('small');
  const lapRows = h('tbody');
  const swButton = h('button', {
    onclick: () => update((st) => { st.stopwatch = applyClockAction(st.stopwatch, st.stopwatch.running ? 'pause' : 'start', now()); }),
  });
  const records = () => {
    const { splits } = lapStats(state.stopwatch.laps);
    return state.stopwatch.laps.map((total, i) => ({ lap: i + 1, splitMs: Math.round(splits[i]), totalMs: Math.round(total) }));
  };
  const stopwatchPanel = h('article', { class: 'card' },
    h('h2', { class: 'caps', text: 'Live stopwatch & laps' }),
    h('div', { class: 'mono-time medium' }, swTime, swFraction),
    h('div', { class: 'row' }, swButton, h('button', { text: '+ Lap', onclick: () => update((st) => { st.stopwatch = applyClockAction(st.stopwatch, 'lap', now()); }) })),
    h('div', { class: 'laps' }, h('table', {}, h('thead', {}, h('tr', {}, ['Lap', 'Time', 'Total', '±Avg'].map((t) => h('th', { text: t })))), lapRows)),
    h('div', { class: 'row' },
      h('button', { text: '⤓ Export CSV', onclick: () => download('laps.csv', ['lap,split_ms,total_ms', ...records().map((r) => `${r.lap},${r.splitMs},${r.totalMs}`)].join('\n'), 'text/csv') }),
      h('button', { text: '⤓ Export JSON', onclick: () => download('laps.json', JSON.stringify(records(), null, 2), 'application/json') })));

  function renderLaps() {
    const { splits, fastest, slowest, average } = lapStats(state.stopwatch.laps);
    swButton.textContent = state.stopwatch.running ? 'Pause' : 'Start';
    lapRows.replaceChildren(...splits.map((split, i) => {
      const delta = split - average;
      let mark = h('span', { class: delta > 0 ? 'slow' : 'fast', text: `${delta > 0 ? '+' : '-'}${(Math.abs(delta) / 1000).toFixed(1)}s` });
      if (splits.length > 1 && i === fastest) mark = h('span', { class: 'badge ok', text: 'FASTEST' });
      if (splits.length > 1 && i === slowest) mark = h('span', { class: 'badge warn', text: 'SLOWEST' });
      return h('tr', {}, h('td', { text: String(i + 1) }), h('td', { text: clockTime(split) }), h('td', { text: clockTime(state.stopwatch.laps[i]) }), h('td', {}, mark));
    }).reverse());
  }

  // ---- Tiles and display grid ----
  const tiles = h('div', { class: 'tiles' });
  const heading = h('h2', { class: 'caps' });
  const grid = h('div', { class: 'targets' });
  const tile = (title, text) => h('article', { class: 'card tile' }, h('h3', { class: 'caps', text: title }), h('p', { class: 'muted', text }));

  function renderTiles(status) {
    const session = server();
    if (!session) {
      tiles.replaceChildren(tile('Workspaces', 'This browser · local mode'), tile('Connected displays', 'Sign in to manage displays'),
        tile('Active timers', `${state.timers.filter((t) => t.clock.running).length} running in this browser`), tile('Persistent storage', 'Browser storage'));
      return;
    }
    const online = devices.filter((d) => d.online).length;
    const name = session.workspaces.find((w) => w.id === session.tenantId)?.name || 'Workspace';
    const independent = state.timers.filter((t) => t.clock.running).length;
    tiles.replaceChildren(
      tile('Workspaces', `${name} · ${status.workspaces} total · ${status.users} user(s)`),
      tile('Connected displays', `${online} online · ${devices.length - online} offline`),
      tile('Active timers', `${current().running ? 1 : 0} master · ${independent} independent`),
      tile('Persistent storage', `/appdata · ${(status.storageBytes / 1048576).toFixed(1)} MB · Health: ${status.healthy ? 'OK' : 'FAILED'}`));
  }

  function target(device) {
    const session = server();
    const p = device.effective.profile;
    const host = h('div', { class: 'face' });
    const thumb = h('div', { class: 'thumb', 'aria-hidden': 'true' }, host);
    const face = createFace(host, { ...device.effective, profile: { ...p, showDate: false, showName: false, showSeconds: false }, branding: null });
    face.update(now());
    faces.push(face);
    const run = (name) => guard(async () => { await admin.api(`devices/${device.id}/actions/${name}`, { method: 'POST', body: {} }); toast(`${name}: ${device.name}`); });
    return h('article', { class: 'card target' }, thumb,
      h('div', { class: 'target-info' },
        h('div', { class: 'device-head' }, h('h3', { class: 'caps', text: device.name }), h('span', { class: `badge ${device.online ? 'ok' : 'off'}`, text: device.online ? 'ONLINE' : 'OFFLINE' })),
        h('div', { class: 'muted', text: device.kind === 'kairos' ? 'Kairos dedicated client' : `Slug: /display/${device.slug}` }),
        h('div', { class: 'muted', text: `${device.mirrorOf ? 'Mirroring · ' : ''}Mode: ${p.mode}${p.visual !== 'digital' && p.mode === 'clock' ? ` (${p.visual})` : ''} · Vol: ${p.audio === 'muted' ? 'Muted' : `${Math.round(p.volume * 100)}%`}` }),
        h('div', { class: 'actions' },
          session.canOperate && h('button', { text: 'Identify', onclick: run('identify') }),
          session.canOperate && h('button', { text: 'Edit Profile', onclick: () => go('devices') }),
          device.kind !== 'kairos' && h('button', { text: 'Cast / QR', onclick: guard(() => showQr(admin.api, device)) }))));
  }

  function renderTargets() {
    faces = [];
    const session = server();
    heading.textContent = session ? `Device & cast orchestration — ${devices.length} display target(s)` : 'Device & cast orchestration';
    const add = h('button', { class: 'card pair-tile', onclick: () => go(session ? 'devices' : 'admin') },
      h('strong', { text: session ? '+ Pair New Target Display' : 'Sign in to pair displays' }),
      h('span', { class: 'muted', text: 'Open /display on the screen to get a 6-digit code and QR' }));
    grid.replaceChildren(...devices.map(target), add);
  }

  function render() {
    broadcastButton.textContent = broadcast ? '■ STOP BROADCAST' : '📢 BROADCAST TO ALL';
    live.textContent = broadcast ? 'Broadcast Active ●' : server() ? 'Broadcast Off' : 'Local';
    live.className = `badge ${broadcast ? 'ok' : 'off'}`;
    const clock = current();
    startButton.textContent = clock.elapsedBefore && !clock.running ? '▶ RESUME' : '▶ START';
    startButton.disabled = clock.running;
    pauseButton.disabled = !clock.running;
    chip.textContent = `Current run: ${clock.steps[clock.index].label}${clock.laps.length ? ` · ${clock.laps.length} lap(s)` : ''}`;
    const from = Math.max(0, Math.min(clock.index - 1, clock.steps.length - 3));
    chain.replaceChildren(...clock.steps.slice(from, from + 3).map((step, i) => h('li', {
      class: from + i === clock.index ? 'active' : '', text: `${step.label} (${step.seconds >= 60 ? `${Math.round(step.seconds / 60)}m` : `${step.seconds}s`})`,
    })));
    tick();
  }

  function tick() {
    const clock = current();
    // In local mode nobody else advances the sequence.
    if (!server() && clock.running && remainingMs(clock, now()) <= 0 && clock.index < clock.steps.length - 1) {
      update((st) => {
        const step = st.master.steps[st.master.index + 1];
        st.master = { ...st.master, index: st.master.index + 1, durationMs: step.seconds * 1000, elapsedBefore: 0, anchor: now(), laps: [] };
      });
      render();
      return;
    }
    const left = remainingMs(clock, now());
    const text = hms(left);
    big.textContent = text;
    fraction.textContent = hundredths(left);
    ringText.textContent = text;
    const share = Math.max(0, Math.min(1, left / (clock.durationMs || 1)));
    progress.setAttribute('stroke-dashoffset', String(CIRC * (1 - share)));
    ring.classList.toggle('overtime', left <= 0);
    phase.textContent = `Interval ${clock.index + 1}/${clock.steps.length} · ${clock.steps[clock.index].label} phase · ${left > 0 ? `${formatDuration(left)} remaining` : 'overtime'}`;
    const elapsed = elapsedMs(state.stopwatch, now());
    swTime.textContent = hms(Math.floor(elapsed / 1000) * 1000);
    swFraction.textContent = hundredths(elapsed);
    for (const face of faces) face.update(now());
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    try {
      const session = server();
      let status = null;
      if (session) {
        const [m, d, st] = await Promise.all([admin.api('master'), admin.api('devices'), admin.api('status')]);
        master = m.clock;
        broadcast = m.broadcast;
        devices = d.devices;
        status = st;
      } else {
        broadcast = false;
        devices = [];
      }
      renderTiles(status);
      renderTargets();
      render();
      return status;
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      loading = false;
    }
  }

  root.replaceChildren(tiles, h('div', { class: 'dash-main' }, controller, stopwatchPanel), heading, grid);
  subscribe(() => { renderLaps(); render(); });
  renderLaps();
  render();
  return { refresh, tick, deviceCount: () => devices.length };
}
