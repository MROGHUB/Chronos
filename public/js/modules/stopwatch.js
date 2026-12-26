import { h, guard, download, announce } from '../ui.js';
import { state, update, subscribe, now } from '../state.js';
import { applyClockAction, createSharedClock, elapsedMs, formatDuration, lapStats } from '../time-engine.js';

const fmt = (ms) => formatDuration(ms, { showMs: true, forceHours: true }).slice(0, -1);

export function createStopwatch(root) {
  const display = h('div', { class: 'big', role: 'timer' });
  const toggleButton = h('button', { class: 'primary', onclick: () => toggle() });
  const analytics = h('p', { class: 'muted' });
  const rows = h('tbody');
  const undoButton = h('button', { text: 'Undo reset', onclick: () => undo() });

  const act = (action) => update((st) => { st.stopwatch = applyClockAction(st.stopwatch, action, now()); });
  function toggle() {
    act(state.stopwatch.running ? 'pause' : 'start');
    announce(state.stopwatch.running ? 'Stopwatch started' : 'Stopwatch paused');
  }
  function lap() {
    if (!state.stopwatch.running) return;
    act('lap');
    announce(`Lap ${state.stopwatch.laps.length}`);
  }
  function reset() {
    if (!elapsedMs(state.stopwatch, now())) return;
    update((st) => {
      const paused = applyClockAction(st.stopwatch, 'pause', now());
      st.stopwatchUndo = { clock: paused, names: st.lapNames };
      st.stopwatch = createSharedClock('stopwatch');
      st.lapNames = [];
    });
    announce('Stopwatch reset. Undo is available.');
  }
  function undo() {
    if (!state.stopwatchUndo) return;
    update((st) => {
      st.stopwatch = st.stopwatchUndo.clock;
      st.lapNames = st.stopwatchUndo.names;
      st.stopwatchUndo = null;
    });
  }

  function records() {
    const { splits } = lapStats(state.stopwatch.laps);
    return state.stopwatch.laps.map((total, i) => ({ lap: i + 1, name: state.lapNames[i] || '', splitMs: Math.round(splits[i]), totalMs: Math.round(total) }));
  }
  const csvCell = (value) => {
    const text = String(value);
    // Neutralize spreadsheet formula injection.
    return `"${(/^[=+\-@]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
  };
  const exportCsv = () => download('laps.csv', ['lap,name,split_ms,total_ms', ...records().map((r) => [r.lap, csvCell(r.name), r.splitMs, r.totalMs].join(','))].join('\n'), 'text/csv');
  const exportJson = () => download('laps.json', JSON.stringify(records(), null, 2), 'application/json');

  function renderLaps() {
    const { splits, fastest, slowest, average } = lapStats(state.stopwatch.laps);
    analytics.textContent = splits.length ? `Fastest ${fmt(splits[fastest])} · Slowest ${fmt(splits[slowest])} · Average ${fmt(average)}` : 'No laps yet.';
    rows.replaceChildren(...splits.map((split, i) => h('tr', { class: splits.length > 1 && i === fastest ? 'fastest' : splits.length > 1 && i === slowest ? 'slowest' : '' },
      h('td', { text: String(i + 1) }),
      h('td', {}, h('input', {
        value: state.lapNames[i] || '', maxlength: 60, 'aria-label': `Name of lap ${i + 1}`,
        onchange: (e) => update((st) => { st.lapNames[i] = e.target.value; }),
      })),
      h('td', { text: `${fmt(split)}${splits.length > 1 ? ` (${split >= average ? '+' : '-'}${fmt(Math.abs(split - average))})` : ''}` }),
      h('td', { text: fmt(state.stopwatch.laps[i]) }),
    )).reverse());
    toggleButton.textContent = state.stopwatch.running ? 'Pause (Space)' : 'Start (Space)';
    undoButton.disabled = !state.stopwatchUndo;
  }

  root.replaceChildren(
    h('h2', { text: 'Stopwatch' }), display,
    h('div', { class: 'row' }, toggleButton,
      h('button', { text: 'Lap (L)', onclick: lap }), h('button', { text: 'Reset (R)', onclick: reset }), undoButton,
      h('button', { text: 'Export CSV', onclick: guard(exportCsv) }), h('button', { text: 'Export JSON', onclick: guard(exportJson) })),
    analytics,
    h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ['#', 'Name', 'Split (vs average)', 'Total'].map((t) => h('th', { text: t })))), rows)),
  );
  subscribe(renderLaps);
  renderLaps();
  return { toggle, lap, reset, tick: () => { display.textContent = fmt(elapsedMs(state.stopwatch, now())); } };
}
