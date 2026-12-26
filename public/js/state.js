// Local-mode state. Persisted per browser and mirrored between windows with BroadcastChannel.
import { createSharedClock, monotonicNow } from './time-engine.js';

const KEY = 'chronos.local.v1';
export const DEFAULTS = () => ({
  theme: 'midnight',
  muted: false,
  profile: {
    visual: 'digital', face: 'minimalist', sweep: true, hour12: false, showSeconds: true, showMs: false,
    showDate: true, showWeek: true, showUnix: false, color: '#f4f6fb', background: '#0b0f17', gradient: false,
    background2: '#1b2440', scale: 1,
  },
  zones: ['UTC', 'America/New_York', 'Europe/London', 'Asia/Tokyo'],
  alarms: [],
  stopwatch: createSharedClock('stopwatch'),
  lapNames: [],
  stopwatchUndo: null,
  timers: [],
  master: null,
});

function load() {
  try {
    return { ...DEFAULTS(), ...JSON.parse(localStorage.getItem(KEY) || '{}') };
  } catch {
    return DEFAULTS();
  }
}

export const state = load();
const listeners = new Set();
let channel = null;
try {
  channel = new BroadcastChannel('chronos');
  channel.onmessage = () => {
    Object.assign(state, load());
    for (const fn of listeners) fn();
  };
} catch {
  // BroadcastChannel is unavailable; windows simply do not mirror.
}

export function update(mutate) {
  mutate(state);
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* private mode or quota */ }
  channel?.postMessage('changed');
  for (const fn of listeners) fn();
}

export const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
let serverOffset = 0;
export const setServerOffset = (value) => { serverOffset = value; };
export const now = () => monotonicNow() + serverOffset;
