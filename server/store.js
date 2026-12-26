import fs from 'node:fs';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DEFAULT_PROFILE, HttpError } from './validate.js';
import { createSharedClock, applyClockAction } from '../public/js/time-engine.js';
import { log } from './logger.js';

const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
export const slugify = (name) => `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'display'}-${crypto.randomBytes(5).toString('hex')}`;

export function createStore(appdata) {
  const events = new EventEmitter();
  let settings;
  let tenants;
  let registry;
  let schedules;

  function reload() {
    settings = appdata.readJson('config/settings.json');
    tenants = appdata.readJson('config/tenants.json');
    registry = appdata.readJson('data/devices.json');
    schedules = appdata.readJson('data/schedules.json');
    events.emit('change', { type: 'reload' });
  }

  const persist = {
    settings: () => appdata.writeJson('config/settings.json', settings),
    tenants: () => appdata.writeJson('config/tenants.json', tenants),
    devices: () => appdata.writeJson('data/devices.json', registry),
    schedules: () => appdata.writeJson('data/schedules.json', schedules),
  };
  function save(kind, change) {
    persist[kind]();
    if (change) events.emit('change', change);
  }

  function rotateAudit() {
    const file = appdata.resolve('data/audit.jsonl');
    const { auditMaxBytes, auditMaxDays } = settings.retention;
    let size = 0;
    try { size = fs.statSync(file).size; } catch { return; }
    if (size >= auditMaxBytes) fs.renameSync(file, appdata.resolve(`data/audit-${Date.now()}.jsonl`));
    const cutoff = Date.now() - auditMaxDays * 86400000;
    for (const name of fs.readdirSync(appdata.resolve('data'))) {
      const match = /^audit-(\d+)\.jsonl$/.exec(name);
      if (match && Number(match[1]) < cutoff) fs.rmSync(appdata.resolve('data', name), { force: true });
    }
  }

  function audit(principal, action, tenantId, detail = {}) {
    const entry = { ts: new Date().toISOString(), actor: principal?.name || 'system', role: principal?.role || null, tenantId: tenantId || null, action, detail };
    try {
      rotateAudit();
      fs.appendFileSync(appdata.resolve('data/audit.jsonl'), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch (err) {
      log.error('audit write failed', { error: err.message });
    }
  }

  function readAudit(tenantId, limit = 200) {
    let text = '';
    try { text = fs.readFileSync(appdata.resolve('data/audit.jsonl'), 'utf8'); } catch { return []; }
    const out = [];
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
      if (!lines[i]) continue;
      try {
        const e = JSON.parse(lines[i]);
        if (!tenantId || e.tenantId === tenantId) out.push(e);
      } catch {
        // A partially written final line after power loss is skipped.
      }
    }
    return out;
  }

  function addTenant({ name, timeZone = '' }) {
    const tenant = { id: newId('ten'), name, timeZone, branding: { name: '', accent: '', logo: '' } };
    tenants.tenants.push(tenant);
    save('tenants', { type: 'tenants' });
    return tenant;
  }

  function getTenant(id) {
    const t = tenants.tenants.find((x) => x.id === id);
    if (!t) throw new HttpError(404, 'Workspace not found');
    return t;
  }

  function removeTenant(id) {
    getTenant(id);
    if (tenants.tenants.length === 1) throw new HttpError(409, 'The last workspace cannot be deleted');
    if (registry.devices.some((d) => d.tenantId === id)) throw new HttpError(409, 'Delete or move its displays first');
    if (tenants.users.some((u) => u.tenantId === id && u.role === 'SuperAdmin')) throw new HttpError(409, 'A SuperAdmin belongs to this workspace');
    tenants.tenants = tenants.tenants.filter((t) => t.id !== id);
    tenants.users = tenants.users.filter((u) => u.tenantId !== id);
    tenants.apiKeys = tenants.apiKeys.filter((k) => k.tenantId !== id);
    schedules.alarms = schedules.alarms.filter((a) => a.tenantId !== id);
    schedules.playlists = schedules.playlists.filter((p) => p.tenantId !== id);
    delete schedules.dim[id];
    save('schedules');
    save('tenants', { type: 'tenants' });
  }

  function addUser({ username, passwordHash, role, tenantId }) {
    if (tenants.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      throw new HttpError(409, 'Username already exists');
    }
    const user = { id: newId('usr'), username, passwordHash, role, tenantId, tokenVersion: 1 };
    tenants.users.push(user);
    save('tenants');
    return user;
  }

  function getDevice(id, tenantId) {
    const d = registry.devices.find((x) => x.id === id && (!tenantId || x.tenantId === tenantId));
    if (!d) throw new HttpError(404, 'Display not found');
    return d;
  }

  function addDevice({ name, tenantId, group = '', tags = [], profile = {}, kind = 'display', mirrorOf = '', tokenHash }) {
    const device = {
      id: newId('dev'), slug: slugify(name), name, tenantId, group, tags, profile, kind, mirrorOf,
      ...(tokenHash && { tokenHash }),
      blackout: false, banner: null, createdAt: new Date().toISOString(), lastSeen: null, ip: '', viewport: '',
    };
    registry.devices.push(device);
    save('devices', { type: 'devices', tenantId });
    return device;
  }

  function updateDevice(id, patch, tenantId) {
    const device = getDevice(id, tenantId);
    Object.assign(device, patch);
    save('devices', { type: 'device', tenantId: device.tenantId, deviceId: id });
    return device;
  }

  /** Presence data changes often; it is persisted without triggering a config push. */
  function touchDevice(device, fields) {
    Object.assign(device, fields, { lastSeen: new Date().toISOString() });
    save('devices');
  }

  function removeDevice(id, tenantId) {
    const device = getDevice(id, tenantId);
    registry.devices = registry.devices.filter((d) => d.id !== id);
    for (const d of registry.devices) if (d.mirrorOf === id) d.mirrorOf = '';
    delete schedules.clocks[`${device.tenantId}:device:${id}:timer`];
    delete schedules.clocks[`${device.tenantId}:device:${id}:stopwatch`];
    save('schedules');
    save('devices', { type: 'removed', tenantId: device.tenantId, deviceId: id, slug: device.slug });
    return device;
  }

  const clockKey = (tenantId, scope, id, kind) => `${tenantId}:${scope}:${id}:${kind}`;
  const scopeFor = (device) => {
    const profile = { ...DEFAULT_PROFILE, ...settings.defaultProfile, ...device.profile };
    return profile.sync === 'group' && device.group ? ['group', device.group] : ['device', device.id];
  };

  function getClock(tenantId, scope, id, kind) {
    return schedules.clocks[clockKey(tenantId, scope, id, kind)] || createSharedClock(kind, kind === 'timer' ? 5 * 60000 : 0);
  }

  function actOnClock(tenantId, scope, id, kind, action, value) {
    const next = applyClockAction(getClock(tenantId, scope, id, kind), action, Date.now(), value);
    delete next.notified;
    schedules.clocks[clockKey(tenantId, scope, id, kind)] = next;
    save('schedules', { type: 'clocks', tenantId });
    return next;
  }

  const masterKey = (tenantId) => clockKey(tenantId, 'workspace', 'master', 'timer');
  const getMaster = (tenantId) => schedules.clocks[masterKey(tenantId)]
    || { ...createSharedClock('timer', 25 * 60000), steps: [{ label: 'Work', seconds: 1500 }], index: 0 };

  function saveMaster(tenantId, clock) {
    schedules.clocks[masterKey(tenantId)] = clock;
    save('schedules', { type: 'clocks', tenantId });
    return clock;
  }

  /** "load" replaces the interval sequence; other actions match ordinary clocks. */
  function actOnMaster(tenantId, action, steps) {
    let next = getMaster(tenantId);
    const at = Date.now();
    if (action === 'load') next = { ...createSharedClock('timer', steps[0].seconds * 1000), steps, index: 0 };
    else if (action === 'reset') next = { ...createSharedClock('timer', next.steps[0].seconds * 1000), steps: next.steps, index: 0 };
    else next = applyClockAction(next, action, at);
    delete next.notified;
    return saveMaster(tenantId, next);
  }

  /** Effective configuration a display renders: global defaults overlaid with device overrides. */
  function baseConfig(device) {
    const tenant = tenants.tenants.find((t) => t.id === device.tenantId);
    const profile = { ...DEFAULT_PROFILE, ...settings.defaultProfile, ...device.profile };
    profile.timeZone ||= tenant?.timeZone || '';
    const [scope, id] = scopeFor(device);
    // A broadcast temporarily shows the master timer without touching the saved profile.
    const broadcast = Boolean(tenant?.broadcast);
    if (broadcast) profile.mode = 'timer';
    return {
      id: device.id, slug: device.slug, name: device.name, group: device.group, profile,
      blackout: device.blackout, banner: device.banner,
      dim: schedules.dim[device.tenantId] || null,
      playlist: schedules.playlists.find((p) => p.id === profile.playlistId && p.tenantId === device.tenantId) || null,
      broadcast,
      clocks: { timer: broadcast ? getMaster(device.tenantId) : getClock(device.tenantId, scope, id, 'timer'), stopwatch: getClock(device.tenantId, scope, id, 'stopwatch') },
      branding: tenant?.branding || null,
    };
  }

  /** What a client renders. A mirroring client shows its source under its own identity. */
  function displayConfig(device) {
    const source = device.mirrorOf && device.mirrorOf !== 'master'
      ? registry.devices.find((d) => d.id === device.mirrorOf && d.tenantId === device.tenantId) : null;
    const config = baseConfig(source || device);
    if (device.mirrorOf === 'master') {
      config.profile.mode = 'timer';
      config.clocks.timer = getMaster(device.tenantId);
    }
    if (source) {
      Object.assign(config, {
        id: device.id, slug: device.slug, name: device.name, group: device.group,
        blackout: device.blackout || config.blackout, banner: device.banner || config.banner,
      });
    }
    return { ...config, kind: device.kind, mirrorOf: device.mirrorOf };
  }

  reload();
  return {
    events, reload, save, audit, readAudit, addTenant, getTenant, removeTenant, addUser,
    getDevice, addDevice, updateDevice, touchDevice, removeDevice, getClock, actOnClock, getMaster, actOnMaster, saveMaster, scopeFor, displayConfig, newId,
    get settings() { return settings; },
    get tenants() { return tenants; },
    get devices() { return registry.devices; },
    get schedules() { return schedules; },
  };
}
