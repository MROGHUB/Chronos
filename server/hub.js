import { WebSocketServer } from 'ws';
import { zonedParts, remainingMs } from '../public/js/time-engine.js';
import { hasRole } from './auth.js';
import { log } from './logger.js';

const HEARTBEAT_MS = 15000;
const OFFLINE_GRACE_MS = 20000;

export function createHub({ server, store, auth, dispatcher, allowedOrigin, clientIp }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const displays = new Map(); // deviceId -> Set<socket>
  const admins = new Set();
  const offlineTimers = new Map();
  const firedAlarms = new Map();

  const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  const toAdmins = (tenantId, msg) => {
    for (const ws of admins) if (ws.principal.role === 'SuperAdmin' || ws.principal.tenantId === tenantId) send(ws, msg);
  };
  const toDevice = (deviceId, msg) => {
    const set = displays.get(deviceId);
    for (const ws of set || []) send(ws, msg);
    return set?.size || 0;
  };
  const isOnline = (deviceId) => Boolean(displays.get(deviceId)?.size);
  const pushConfig = (device) => toDevice(device.id, { type: 'config', config: store.displayConfig(device) });

  function reject(socket, status) {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws') return reject(socket, '404 Not Found');
    // Kairos authenticates with its own token, never a cookie, so no Origin check applies.
    if (url.searchParams.get('client') === 'kairos') {
      const client = auth.authenticateClient(req);
      if (!client) return reject(socket, '401 Unauthorized');
      return wss.handleUpgrade(req, socket, head, (ws) => onDisplay(ws, client.id, req, client.tokenHash));
    }
    if (!allowedOrigin(req)) return reject(socket, '403 Forbidden');
    const slug = url.searchParams.get('display');
    let device = null;
    let principal = null;
    if (slug) {
      device = store.devices.find((d) => d.slug === slug && d.kind !== 'kairos');
      if (!device) return reject(socket, '404 Not Found');
    } else {
      principal = auth.authenticate(req);
      if (!hasRole(principal, 'KioskViewer')) return reject(socket, '401 Unauthorized');
    }
    wss.handleUpgrade(req, socket, head, (ws) => (device ? onDisplay(ws, device.id, req) : onAdmin(ws, principal, req)));
  });

  function common(ws) {
    ws.alive = true;
    ws.budget = 60;
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', (err) => log.debug('socket error', { error: err.message }));
  }

  /** Parses, rate-limits and answers time-sync; returns other messages. */
  function read(ws, data) {
    const t1 = Date.now();
    if ((ws.budget -= 1) < 0) return null;
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return null; }
    if (!msg || typeof msg !== 'object') return null;
    if (msg.type === 'time' && Number.isFinite(msg.t0)) {
      send(ws, { type: 'time', t0: msg.t0, t1, t2: Date.now() });
      return null;
    }
    return msg;
  }

  function onDisplay(ws, deviceId, req, tokenHash) {
    common(ws);
    ws.tokenHash = tokenHash;
    const device = store.devices.find((d) => d.id === deviceId);
    ws.req = req;
    let set = displays.get(deviceId);
    if (!set) displays.set(deviceId, (set = new Set()));
    set.add(ws);
    const wasPending = offlineTimers.get(deviceId);
    clearTimeout(wasPending);
    offlineTimers.delete(deviceId);
    store.touchDevice(device, { ip: clientIp(req) });
    if (set.size === 1 && !wasPending) dispatcher.emit('device.online', device.tenantId, { id: device.id, name: device.name });
    toAdmins(device.tenantId, { type: 'presence', deviceId, online: true });
    pushConfig(device);

    ws.on('message', (data) => {
      const msg = read(ws, data);
      const current = store.devices.find((d) => d.id === deviceId);
      if (msg?.type === 'hello' && current && typeof msg.version === 'string') {
        store.touchDevice(current, { clientVersion: msg.version.replace(/[^\w.+-]/g, '').slice(0, 32) });
      }
      if (msg?.type === 'hello' && current && typeof msg.viewport === 'string' && /^\d{2,5}x\d{2,5}$/.test(msg.viewport)) {
        store.touchDevice(current, { viewport: msg.viewport });
        toAdmins(current.tenantId, { type: 'changed', what: 'presence' });
      }
    });

    ws.on('close', () => {
      set.delete(ws);
      if (set.size) return;
      displays.delete(deviceId);
      const current = store.devices.find((d) => d.id === deviceId);
      if (!current || closing) return;
      store.touchDevice(current, {});
      toAdmins(current.tenantId, { type: 'presence', deviceId, online: false });
      offlineTimers.set(deviceId, setTimeout(() => {
        offlineTimers.delete(deviceId);
        dispatcher.emit('device.offline', current.tenantId, { id: current.id, name: current.name });
      }, OFFLINE_GRACE_MS).unref());
    });
  }

  function onAdmin(ws, principal, req) {
    common(ws);
    ws.principal = principal;
    ws.req = req;
    admins.add(ws);
    ws.on('message', (data) => read(ws, data));
    ws.on('close', () => admins.delete(ws));
  }

  store.events.on('change', (change) => {
    if (change.type === 'removed') {
      for (const ws of displays.get(change.deviceId) || []) ws.close(4004, 'removed');
      for (const device of store.devices) if (device.tenantId === change.tenantId && isOnline(device.id)) pushConfig(device);
    } else {
      for (const device of store.devices) {
        if (change.type === 'device' && change.deviceId !== device.id && change.deviceId !== device.mirrorOf) continue;
        if (change.tenantId && change.tenantId !== device.tenantId) continue;
        if (isOnline(device.id)) pushConfig(device);
      }
    }
    toAdmins(change.tenantId, { type: 'changed', what: change.type });
  });

  /** Sends an alert to the display and/or the consoles according to its audio routing. */
  function ring(device, label, kind) {
    const { profile } = store.displayConfig(device);
    const sound = { type: 'ring', kind, label, chime: profile.chime, volume: profile.volume, deviceId: device.id, name: device.name };
    const play = ['device', 'both'].includes(profile.audio);
    toDevice(device.id, { ...sound, play });
    // Clients mirroring this display hear what it hears.
    for (const mirror of store.devices) {
      if (mirror.mirrorOf === device.id) toDevice(mirror.id, { ...sound, play, deviceId: mirror.id, name: mirror.name });
    }
    if (['admin', 'both'].includes(profile.audio)) toAdmins(device.tenantId, { ...sound, play: true });
  }

  function tick(now = Date.now()) {
    for (const alarm of store.schedules.alarms) {
      if (!alarm.enabled) continue;
      const tenant = store.tenants.tenants.find((t) => t.id === alarm.tenantId);
      const t = zonedParts(now, alarm.timeZone || tenant?.timeZone || undefined);
      const hhmm = `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;
      const stamp = `${t.year}-${t.month}-${t.day} ${hhmm}`;
      if (hhmm !== alarm.time || (alarm.days.length && !alarm.days.includes(t.weekday)) || firedAlarms.get(alarm.id) === stamp) continue;
      firedAlarms.set(alarm.id, stamp);
      for (const device of store.devices) {
        if (device.tenantId !== alarm.tenantId) continue;
        if (alarm.group && device.group !== alarm.group) continue;
        if (device.mirrorOf && device.mirrorOf !== 'master') continue;
        ring(device, alarm.label, 'alarm');
      }
      dispatcher.emit('alarm.fired', alarm.tenantId, { id: alarm.id, label: alarm.label });
    }
    for (const [key, clock] of Object.entries(store.schedules.clocks)) {
      if (clock.kind !== 'timer' || !clock.running || clock.notified || remainingMs(clock, now) > 0) continue;
      const [tenantId, scope, id] = key.split(':');
      const master = scope === 'workspace';
      const targets = store.devices.filter((d) => {
        if (d.tenantId !== tenantId) return false;
        if (master && d.mirrorOf === 'master') return true;
        if (d.mirrorOf) return false;
        if (master) return Boolean(store.tenants.tenants.find((t) => t.id === tenantId)?.broadcast);
        const [s, i] = store.scopeFor(d);
        return s === scope && i === id;
      });
      if (master && clock.index < clock.steps.length - 1) {
        // Chain to the next interval, carrying the overshoot so sequences do not drift.
        const overshoot = -remainingMs(clock, now);
        const step = clock.steps[clock.index + 1];
        store.saveMaster(tenantId, { ...clock, index: clock.index + 1, durationMs: step.seconds * 1000, elapsedBefore: 0, anchor: now - overshoot, laps: [] });
        for (const device of targets) ring(device, step.label, 'timer');
        continue;
      }
      clock.notified = true;
      store.save('schedules');
      for (const device of targets) ring(device, 'Timer finished', 'timer');
      dispatcher.emit('timer.finished', tenantId, { id: key, label: targets[0]?.name || id });
    }
    for (const device of store.devices) {
      if (device.banner && device.banner.expiresAt <= now) store.updateDevice(device.id, { banner: null });
    }
  }

  const ticker = setInterval(() => {
    try { tick(); } catch (err) { log.error('scheduler failed', { error: err.message }); }
  }, 1000);
  /** Drops sockets whose client token has been rotated. */
  const disconnect = (deviceId) => { for (const ws of displays.get(deviceId) || []) ws.close(4001, 'token rotated'); };

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      // Revoke consoles whose session or API key is no longer valid.
      if (ws.principal && !auth.authenticate(ws.req)) { ws.close(4001, 'session ended'); continue; }
      ws.alive = false;
      ws.budget = 60;
      ws.ping();
    }
  }, HEARTBEAT_MS);
  ticker.unref();
  heartbeat.unref();

  let closing = false;
  async function close() {
    closing = true;
    clearInterval(ticker);
    clearInterval(heartbeat);
    for (const t of offlineTimers.values()) clearTimeout(t);
    for (const ws of wss.clients) ws.close(1001, 'server shutting down');
    const deadline = Date.now() + 3000;
    while (wss.clients.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  }

  return {
    tick, ring, toDevice, isOnline, disconnect, close,
    stats: () => ({ connections: wss.clients.size, displaysOnline: displays.size }),
  };
}
