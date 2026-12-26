import { h, s, field, announce } from '../ui.js';
import { state, update, subscribe, now } from '../state.js';
import { applyClockAction, createSharedClock, remainingMs, formatDuration } from '../time-engine.js';
import { playChime } from '../audio.js';

const CIRC = 2 * Math.PI * 66;
const PRESETS = {
  Pomodoro: { repeat: 4, steps: [{ label: 'Focus', seconds: 1500 }, { label: 'Break', seconds: 300 }] },
  HIIT: { repeat: 8, steps: [{ label: 'Work', seconds: 40 }, { label: 'Rest', seconds: 20 }] },
  Tabata: { repeat: 8, steps: [{ label: 'Work', seconds: 20 }, { label: 'Rest', seconds: 10 }] },
};

export function makeTimer(name, steps, repeat = 1, autoChain = true) {
  const sequence = [];
  for (let r = 0; r < repeat; r += 1) sequence.push(...steps);
  return {
    id: crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`,
    name, steps: sequence.slice(0, 200), index: 0, autoChain, rang: false,
    clock: createSharedClock('timer', sequence[0].seconds * 1000),
  };
}

/** Moves a finished timer to its next step, or flags it once for overtime. Returns "chain", "done" or null. */
export function advanceTimer(timer, at) {
  if (!timer.clock.running || remainingMs(timer.clock, at) > 0) return null;
  if (timer.autoChain && timer.index < timer.steps.length - 1) {
    // Carry the overshoot into the next step so long sequences do not drift.
    const overshoot = -remainingMs(timer.clock, at);
    timer.index += 1;
    timer.clock = { ...createSharedClock('timer', timer.steps[timer.index].seconds * 1000), running: true, anchor: at - overshoot };
    return 'chain';
  }
  if (timer.rang) return null;
  timer.rang = true;
  return 'done';
}

function favicon(text) {
  const link = document.getElementById('favicon');
  if (!link) return;
  if (!text) { link.href = 'icons/icon.svg'; return; }
  const canvas = h('canvas', { width: 64, height: 64 });
  const g = canvas.getContext('2d');
  g.fillStyle = '#0b0f17';
  g.fillRect(0, 0, 64, 64);
  g.fillStyle = '#ffffff';
  g.font = 'bold 34px sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, 32, 34);
  link.href = canvas.toDataURL('image/png');
}

export function createTimers(root) {
  const grid = h('div', { class: 'grid' });
  let views = [];
  let lastIcon = '';

  const mutate = (id, fn) => update((st) => {
    const timer = st.timers.find((t) => t.id === id);
    if (timer) fn(timer);
  });
  const toggle = (id = state.timers[0]?.id) => mutate(id, (t) => {
    t.clock = applyClockAction(t.clock, t.clock.running ? 'pause' : 'start', now());
    announce(`${t.name} ${t.clock.running ? 'started' : 'paused'}`);
  });
  const reset = (id = state.timers[0]?.id) => mutate(id, (t) => {
    t.index = 0;
    t.rang = false;
    t.clock = createSharedClock('timer', t.steps[0].seconds * 1000);
  });

  function card(timer) {
    const progress = s('circle', { class: 'progress', cx: 75, cy: 75, r: 66, 'stroke-dasharray': CIRC });
    const label = s('text', { x: 75, y: 75 });
    const ring = s('svg', { class: 'ring', viewBox: '0 0 150 150', role: 'timer', 'aria-label': timer.name },
      s('circle', { class: 'track', cx: 75, cy: 75, r: 66 }), progress, label);
    const step = h('p', { class: 'muted' });
    const button = h('button', { class: 'primary', onclick: () => toggle(timer.id) });
    const node = h('article', { class: 'card' }, h('h3', { text: timer.name }), ring, step,
      h('div', { class: 'row' }, button, h('button', { text: 'Reset', onclick: () => reset(timer.id) }),
        h('button', { class: 'danger', text: 'Remove', onclick: () => update((st) => { st.timers = st.timers.filter((t) => t.id !== timer.id); }) })));
    return { id: timer.id, node, ring, progress, label, step, button };
  }

  function render() {
    views = state.timers.map(card);
    grid.replaceChildren(...views.map((v) => v.node));
    tick();
  }

  function tick() {
    let title = '';
    let icon = '';
    for (const view of views) {
      const timer = state.timers.find((t) => t.id === view.id);
      if (!timer) continue;
      const left = remainingMs(timer.clock, now());
      const fraction = Math.max(0, Math.min(1, left / (timer.clock.durationMs || 1)));
      view.progress.setAttribute('stroke-dashoffset', String(CIRC * (1 - fraction)));
      view.label.textContent = formatDuration(left);
      view.ring.setAttribute('class', `ring ${left <= 0 ? 'overtime' : fraction < 0.2 ? 'warning' : ''}`);
      view.step.textContent = `${timer.steps[timer.index].label} · step ${timer.index + 1} of ${timer.steps.length}${left < 0 ? ' · overtime' : ''}`;
      view.button.textContent = timer.clock.running ? 'Pause' : 'Start';
      if (timer.clock.running && !title) {
        title = `${formatDuration(left)} ${timer.name}`;
        icon = left > 60000 ? `${Math.ceil(left / 60000)}` : `${Math.max(0, Math.ceil(left / 1000))}`;
      }
    }
    document.title = title ? `${title} · Chronos` : 'Chronos';
    if (icon !== lastIcon) favicon((lastIcon = icon));
  }

  /** Runs even when the view is hidden so chains and alerts are never missed. */
  function background() {
    const at = now();
    if (!state.timers.some((t) => t.clock.running && remainingMs(t.clock, at) <= 0 && !(t.rang && !(t.autoChain && t.index < t.steps.length - 1)))) return;
    update((st) => {
      for (const timer of st.timers) {
        const result = advanceTimer(timer, at);
        if (!result) continue;
        if (!st.muted) playChime();
        announce(result === 'done' ? `${timer.name} finished` : `${timer.name}: ${timer.steps[timer.index].label}`);
      }
    });
  }

  const name = h('input', { value: 'Timer', maxlength: 40 });
  const minutes = h('input', { type: 'number', min: 0, max: 5999, value: 5 });
  const seconds = h('input', { type: 'number', min: 0, max: 59, value: 0 });
  const steps = h('textarea', { rows: 3, placeholder: 'Warm up 300\nSprint 30\nRecover 90' });
  const repeat = h('input', { type: 'number', min: 1, max: 50, value: 1 });
  const chain = h('input', { type: 'checkbox', checked: true });

  function add() {
    const parsed = steps.value.split('\n').map((line) => /^(.*?)\s+(\d{1,5})$/.exec(line.trim())).filter(Boolean)
      .map((m) => ({ label: m[1].slice(0, 30), seconds: Math.max(1, Number(m[2])) }));
    const total = Number(minutes.value) * 60 + Number(seconds.value);
    const list = parsed.length ? parsed : total > 0 ? [{ label: name.value || 'Timer', seconds: total }] : [];
    if (!list.length) return announce('Enter a duration or interval steps');
    update((st) => st.timers.push(makeTimer(name.value || 'Timer', list, Math.min(50, Number(repeat.value) || 1), chain.checked)));
  }

  root.replaceChildren(
    h('h2', { text: 'Timers and intervals' }),
    h('form', { class: 'card', onsubmit: (e) => { e.preventDefault(); add(); } },
      h('div', { class: 'form' }, field('Name', name), field('Minutes', minutes), field('Seconds', seconds),
        field('Interval steps: label then seconds', steps), field('Rounds', repeat), field('Auto-chain steps', chain)),
      h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit', text: 'Add timer' }),
        Object.entries(PRESETS).map(([key, preset]) => h('button', { type: 'button', text: key, onclick: () => update((st) => st.timers.push(makeTimer(key, preset.steps, preset.repeat))) })))),
    h('div', { class: 'row' }), grid,
  );

  let shape = '';
  subscribe(() => {
    const next = state.timers.map((t) => t.id).join();
    if (next !== shape) { shape = next; render(); } else tick();
  });
  shape = state.timers.map((t) => t.id).join();
  render();
  return { toggle: () => toggle(), reset: () => reset(), tick, background };
}
