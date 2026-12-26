export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (message) => { throw new HttpError(400, message); };
const BANNED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function obj(value, name = 'body') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${name} must be an object`);
  for (const k of Object.keys(value)) if (BANNED_KEYS.has(k)) fail(`${name} contains a forbidden key`);
  return value;
}

export function str(value, name, { max = 120, min = 0, pattern } = {}) {
  if (typeof value !== 'string') fail(`${name} must be a string`);
  // Strip control characters; output encoding is handled by the client using textContent.
  const out = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  if (out.length < min) fail(`${name} is too short`);
  if (out.length > max) fail(`${name} is too long`);
  if (pattern && !pattern.test(out)) fail(`${name} has an invalid format`);
  return out;
}

export function num(value, name, { min = -Number.MAX_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n) || n < min || n > max) fail(`${name} must be a number from ${min} to ${max}`);
  return n;
}

export function bool(value, name) {
  if (typeof value !== 'boolean') fail(`${name} must be true or false`);
  return value;
}

export function oneOf(value, name, allowed) {
  if (!allowed.includes(value)) fail(`${name} must be one of: ${allowed.join(', ')}`);
  return value;
}

export function list(value, name, fn, max = 100) {
  if (!Array.isArray(value) || value.length > max) fail(`${name} must be a list of at most ${max} items`);
  return value.map((v, i) => fn(v, `${name}[${i}]`));
}

export const hhmm = (v, name) => str(v, name, { pattern: /^([01]\d|2[0-3]):[0-5]\d$/ });
export const hexColor = (v, name) => str(v, name, { pattern: /^#[0-9a-fA-F]{6}$/ });
export const ident = (v, name) => str(v, name, { min: 1, max: 64, pattern: /^[A-Za-z0-9_-]+$/ });
export const optionalIdent = (v, name) => (v === '' || v === null ? '' : ident(v, name));

export function timeZone(value, name) {
  const tz = str(value, name, { max: 64 });
  if (!tz) return '';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    fail(`${name} is not a valid IANA time zone`);
  }
  return tz;
}

/** Applies a {field: validator} shape, ignoring unknown fields. */
export function pick(input, shape, name = 'body') {
  const source = obj(input, name);
  const out = {};
  for (const [key, check] of Object.entries(shape)) {
    if (source[key] !== undefined) out[key] = check(source[key], key);
  }
  return out;
}

export const MODES = ['clock', 'world', 'timer', 'stopwatch', 'countdown', 'slideshow'];
export const VISUALS = ['digital', 'analog', 'flip', 'ambient'];
export const FACES = ['minimalist', 'chronometer', 'bauhaus', 'roman', 'railway'];
const assetName = (v, n) => str(v, n, { max: 160, pattern: /^$|^[A-Za-z0-9_-]+\.[a-z0-9]{2,4}$/ });

export const profileShape = {
  mode: (v, n) => oneOf(v, n, MODES),
  visual: (v, n) => oneOf(v, n, VISUALS),
  face: (v, n) => oneOf(v, n, FACES),
  sweep: bool, hour12: bool, showSeconds: bool, showDate: bool, showWeek: bool, showName: bool,
  color: hexColor, background: hexColor, gradient: bool, background2: hexColor,
  backgroundImage: assetName,
  blur: (v, n) => num(v, n, { min: 0, max: 30 }),
  scale: (v, n) => num(v, n, { min: 0.5, max: 2 }),
  rotation: (v, n) => oneOf(v, n, [0, 90, 180, 270]),
  pixelShift: bool, wakeLock: bool,
  offlineFallback: (v, n) => oneOf(v, n, ['continue', 'message', 'black']),
  timeZone,
  zones: (v, n) => list(v, n, timeZone, 24).filter(Boolean),
  countdownTo: (v, n) => str(v, n, { max: 25, pattern: /^$|^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/ }),
  countdownLabel: (v, n) => str(v, n, { max: 80 }),
  playlistId: optionalIdent,
  sync: (v, n) => oneOf(v, n, ['independent', 'group']),
  audio: (v, n) => oneOf(v, n, ['admin', 'device', 'both', 'muted']),
  volume: (v, n) => num(v, n, { min: 0, max: 1 }),
  chime: assetName,
};

export const DEFAULT_PROFILE = Object.freeze({
  mode: 'clock', visual: 'digital', face: 'minimalist', sweep: true, hour12: false, showSeconds: true,
  showDate: true, showWeek: false, showName: false, color: '#f4f6fb', background: '#0b0f17', gradient: false,
  background2: '#1b2440', backgroundImage: '', blur: 0, scale: 1, rotation: 0, pixelShift: true, wakeLock: true,
  offlineFallback: 'continue', timeZone: '', zones: ['UTC', 'America/New_York', 'Europe/London', 'Asia/Tokyo'],
  countdownTo: '', countdownLabel: '', playlistId: '', sync: 'independent', audio: 'device', volume: 0.7, chime: '',
});
