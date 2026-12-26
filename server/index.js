import express from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import QRCode from 'qrcode';
import { createAppData, ASSET_KINDS } from './appdata.js';
import { migrate, LATEST_SCHEMA } from './migrations.js';
import { createStore } from './store.js';
import { createAuth, createRateLimiter, hashPassword, verifyPassword, hasRole, sha256, parseCookies, ROLES, COOKIE } from './auth.js';
import { createDispatcher, EVENTS } from './webhooks.js';
import { createHub } from './hub.js';
import { createBundle, writeSnapshot, listSnapshots, verifyBundle, restoreBundle } from './backup.js';
import { discoverCastDevices } from './cast-manager.js';
import { beginLogin, finishLogin } from './oidc.js';
import { log } from './logger.js';
import * as v from './validate.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const VERSION = createRequire(import.meta.url)('../package.json').version;
const SECRET_MASK = '********';

export async function createApp({ appdataDir = process.env.APPDATA_DIR || '/appdata' } = {}) {
  const appdata = createAppData(appdataDir);
  appdata.bootstrap();
  const migration = migrate(appdata);
  const store = createStore(appdata);
  const auth = createAuth(appdata, store);
  const initial = await auth.ensureInitialAdmin();
  const dispatcher = createDispatcher({ store });

  const app = express();
  const server = http.createServer(app);
  const trustProxy = process.env.TRUST_PROXY;
  if (trustProxy && trustProxy !== 'false') app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : 1);
  app.disable('x-powered-by');

  const corsOrigins = (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const publicUrl = () => (process.env.PUBLIC_URL || store.settings.publicUrl || '').replace(/\/$/, '');
  const baseUrl = (req) => publicUrl() || `${req.protocol}://${req.get('host')}`;

  /** Browsers always send Origin on cross-site writes and WebSocket upgrades. */
  function allowedOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    if (corsOrigins.includes(origin) || origin === publicUrl()) return true;
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  }
  const clientIp = (req) => {
    if (trustProxy && trustProxy !== 'false') {
      const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').at(-1).trim();
      if (forwarded) return forwarded.slice(0, 45);
    }
    return (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  };

  const hub = createHub({ server, store, auth, dispatcher, allowedOrigin, clientIp });

  const loginLimit = createRateLimiter({ max: 10, windowMs: 15 * 60000 });
  const pairLimit = createRateLimiter({ max: 20, windowMs: 10 * 60000 });
  const claimLimit = createRateLimiter({ max: 10, windowMs: 10 * 60000 });
  const pairings = new Map(); // pairingId -> {code, secretHash, expires, slug}
  const metrics = { requests: new Map(), seconds: 0, count: 0 };

  app.use((req, res, next) => {
    const started = process.hrtime.bigint();
    req.id = crypto.randomUUID();
    res.set({
      'X-Request-Id': req.id,
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'SAMEORIGIN',
      // Uploaded assets may be rendered by a Kairos client on another origin.
      'Cross-Origin-Resource-Policy': req.path.startsWith('/assets/') ? 'cross-origin' : 'same-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    });
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      const key = `${req.method}|${res.statusCode}`;
      metrics.requests.set(key, (metrics.requests.get(key) || 0) + 1);
      metrics.seconds += ms / 1000;
      metrics.count += 1;
      // Display slugs are capabilities, so they are masked in logs.
      const loggedPath = req.originalUrl.split('?')[0].replace(/(\/display\/(?:api\/)?)[^/]+/, '$1***');
      if (!['/healthz', '/readyz', '/metrics'].includes(req.path)) {
        log.info('request', { requestId: req.id, tenantId: req.tenantId || null, method: req.method, path: loggedPath, status: res.statusCode, latencyMs: Math.round(ms * 10) / 10 });
      }
    });
    const origin = req.headers.origin;
    if (origin && corsOrigins.includes(origin)) {
      res.set({ 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'authorization, content-type', 'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE', Vary: 'Origin' });
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // ---- Health and metrics ----
  let ready = true;
  app.get('/healthz', (req, res) => {
    const storage = appdata.healthProbe();
    res.status(storage.ok ? 200 : 503).json({ status: storage.ok ? 'ok' : 'degraded', storage, schema: LATEST_SCHEMA, uptime: Math.round(process.uptime()) });
  });
  app.get('/readyz', (req, res) => res.status(ready ? 200 : 503).json({ ready }));
  app.get('/metrics', (req, res) => {
    const token = process.env.METRICS_TOKEN;
    if (token && req.headers.authorization !== `Bearer ${token}`) return res.sendStatus(401);
    const s = hub.stats();
    const lines = [
      '# TYPE chronos_http_requests_total counter',
      ...[...metrics.requests].map(([k, n]) => { const [m, code] = k.split('|'); return `chronos_http_requests_total{method="${m}",status="${code}"} ${n}`; }),
      '# TYPE chronos_http_request_duration_seconds summary',
      `chronos_http_request_duration_seconds_sum ${metrics.seconds}`,
      `chronos_http_request_duration_seconds_count ${metrics.count}`,
      '# TYPE chronos_websocket_connections gauge', `chronos_websocket_connections ${s.connections}`,
      '# TYPE chronos_displays_registered gauge', `chronos_displays_registered ${store.devices.length}`,
      '# TYPE chronos_displays_online gauge', `chronos_displays_online ${s.displaysOnline}`,
      '# TYPE process_resident_memory_bytes gauge', `process_resident_memory_bytes ${process.memoryUsage().rss}`,
    ];
    res.type('text/plain; version=0.0.4').send(`${lines.join('\n')}\n`);
  });

  // ---- Raw uploads are registered before the JSON parser ----
  const api = express.Router();
  app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, api);

  /** Authenticates, enforces the role, blocks cross-site writes and resolves the workspace. */
  const need = (role) => (req, res, next) => {
    const principal = auth.authenticate(req);
    if (!principal) throw new v.HttpError(401, 'Sign in required');
    if (!hasRole(principal, role)) throw new v.HttpError(403, 'Insufficient role');
    if (!['GET', 'HEAD'].includes(req.method) && principal.kind === 'user' && !allowedOrigin(req)) {
      throw new v.HttpError(403, 'Cross-origin request blocked');
    }
    req.principal = principal;
    const requested = principal.role === 'SuperAdmin' && req.query.tenantId ? String(req.query.tenantId) : principal.tenantId;
    req.tenantId = store.getTenant(requested).id;
    next();
  };
  const audit = (req, action, detail) => store.audit(req.principal, action, req.tenantId, detail);
  const raw = (limit) => express.raw({ type: () => true, limit });

  api.post('/assets/:kind', need('Operator'), raw('9mb'), (req, res) => {
    const name = appdata.saveAsset(req.params.kind, req.tenantId, req.body);
    audit(req, 'asset.upload', { kind: req.params.kind, name });
    res.status(201).json({ name });
  });
  api.post('/backup/verify', need('SuperAdmin'), raw('200mb'), (req, res) => {
    const result = verifyBundle(req.body, LATEST_SCHEMA);
    res.json({ ok: true, createdAt: result.createdAt, schema: result.schema, files: result.files.map((f) => ({ name: f.name, bytes: f.data.length })) });
  });
  api.post('/backup/restore', need('SuperAdmin'), raw('200mb'), (req, res) => {
    const verified = verifyBundle(req.body, LATEST_SCHEMA);
    const safetySnapshot = restoreBundle(appdata, verified);
    migrate(appdata);
    store.reload();
    audit(req, 'backup.restore', { files: verified.files.length, safetySnapshot });
    dispatcher.emit('backup.restored', req.tenantId, { label: safetySnapshot });
    res.json({ ok: true, restored: verified.files.length, safetySnapshot });
  });

  api.use(express.json({ limit: '64kb' }));

  const setSession = (req, res, user) => {
    const secure = process.env.COOKIE_SECURE === 'true' || (process.env.COOKIE_SECURE !== 'false' && req.secure);
    res.cookie(COOKIE, auth.issueSession(user), { httpOnly: true, sameSite: 'strict', secure, maxAge: auth.sessionMs, path: '/' });
  };
  const publicUser = (u) => ({ id: u.id, username: u.username, role: u.role, tenantId: u.tenantId });

  api.get('/meta', (req, res) => res.json({ name: store.settings.serverName, version: VERSION, sso: store.settings.oidc.enabled }));
  api.get('/time', (req, res) => { const t1 = Date.now(); res.json({ t1, t2: Date.now() }); });

  // ---- Authentication ----
  api.post('/auth/login', async (req, res) => {
    if (!allowedOrigin(req)) throw new v.HttpError(403, 'Cross-origin request blocked');
    const ip = clientIp(req);
    loginLimit.check(ip);
    const body = v.obj(req.body);
    const user = await auth.login(v.str(body.username, 'username', { max: 120, min: 1 }), v.str(body.password, 'password', { max: 200, min: 1 }));
    loginLimit.clear(ip);
    setSession(req, res, user);
    store.audit(auth.userPrincipal(user), 'auth.login', user.tenantId, { ip });
    res.json({ user: publicUser(user) });
  });
  api.post('/auth/logout', (req, res) => { res.clearCookie(COOKIE, { path: '/' }); res.json({ ok: true }); });
  api.get('/auth/me', need('KioskViewer'), (req, res) => {
    res.json({ user: { username: req.principal.name, role: req.principal.role, tenantId: req.principal.tenantId } });
  });
  api.post('/auth/password', need('KioskViewer'), async (req, res) => {
    const user = store.tenants.users.find((u) => u.id === req.principal.id);
    if (!user) throw new v.HttpError(403, 'API keys cannot change passwords');
    loginLimit.check(clientIp(req));
    const body = v.obj(req.body);
    if (!(await verifyPassword(String(body.current || ''), user.passwordHash))) throw new v.HttpError(401, 'Current password is wrong');
    user.passwordHash = await hashPassword(v.str(body.next, 'next', { min: 10, max: 200 }));
    user.tokenVersion += 1;
    store.save('tenants');
    auth.clearInitialAdminFile();
    setSession(req, res, user);
    audit(req, 'auth.password', {});
    res.json({ ok: true });
  });

  const ssoConfig = () => {
    const config = store.settings.oidc;
    if (!config.enabled) throw new v.HttpError(404, 'SSO is not enabled');
    return config;
  };
  api.get('/auth/oidc/start', async (req, res) => {
    const { url, flow } = await beginLogin(ssoConfig(), `${baseUrl(req)}/api/auth/oidc/callback`);
    res.cookie('chronos_oidc', auth.sign({ ...flow, exp: Date.now() + 600000 }), { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 600000, path: '/api/auth/oidc' });
    res.redirect(url);
  });
  api.get('/auth/oidc/callback', async (req, res) => {
    loginLimit.check(clientIp(req));
    const flow = auth.unsign(parseCookies(req.headers.cookie).chronos_oidc);
    if (!flow || req.query.state !== flow.state) throw new v.HttpError(401, 'SSO session expired');
    const identity = await finishLogin(ssoConfig(), `${baseUrl(req)}/api/auth/oidc/callback`, String(req.query.code || ''), flow);
    const user = store.tenants.users.find((u) => u.username.toLowerCase() === identity.toLowerCase());
    if (!user) throw new v.HttpError(403, 'No local account matches this identity');
    res.clearCookie('chronos_oidc', { path: '/api/auth/oidc' });
    setSession(req, res, user);
    store.audit(auth.userPrincipal(user), 'auth.sso', user.tenantId, {});
    // A top-level page load from this origin then carries the Strict session cookie.
    res.type('html').send('<!doctype html><meta http-equiv="refresh" content="0;url=/#admin"><a href="/#admin">Continue</a>');
  });

  // ---- Public display endpoints ----
  api.get('/display/:slug', (req, res) => {
    const device = store.devices.find((d) => d.slug === req.params.slug && d.kind !== 'kairos');
    if (!device) throw new v.HttpError(404, 'Display not found');
    res.json(store.displayConfig(device));
  });

  const sweepPairings = () => { for (const [id, p] of pairings) if (p.expires < Date.now()) pairings.delete(id); };
  api.post('/pair/request', async (req, res) => {
    pairLimit.check(clientIp(req));
    sweepPairings();
    if (pairings.size >= 500) throw new v.HttpError(429, 'Too many pending pairings');
    let code;
    do code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    while ([...pairings.values()].some((p) => p.code === code));
    const pairingId = crypto.randomUUID();
    const secret = crypto.randomBytes(24).toString('base64url');
    const client = req.body?.client === 'kairos' ? 'kairos' : 'display';
    pairings.set(pairingId, { code, secretHash: sha256(secret), expires: Date.now() + 10 * 60000, slug: null, client });
    const qr = await QRCode.toDataURL(`${baseUrl(req)}/?claim=${code}#admin`, { margin: 1, width: 320 });
    res.status(201).json({ pairingId, secret, code, qr, expiresIn: 600 });
  });
  api.post('/pair/status', (req, res) => {
    sweepPairings();
    const body = v.obj(req.body);
    const pairing = pairings.get(String(body.pairingId));
    if (!pairing || pairing.secretHash !== sha256(String(body.secret))) return res.json({ status: 'expired' });
    if (!pairing.slug) return res.json({ status: 'pending' });
    if (pairing.client !== 'kairos') return res.json({ status: 'claimed', slug: pairing.slug });
    // The token is handed over exactly once.
    pairings.delete(String(body.pairingId));
    res.json({ status: 'claimed', clientId: pairing.clientId, token: pairing.token });
  });

  // ---- Displays ----
  const profile = (input) => v.pick(input, v.profileShape, 'profile');
  const tags = (value, name) => v.list(value, name, (t, n) => v.str(t, n, { min: 1, max: 32 }), 10);
  const group = (value) => v.str(value, 'group', { max: 48, pattern: /^[A-Za-z0-9 _-]*$/ });
  const deviceShape = { name: (x) => v.str(x, 'name', { min: 1, max: 60 }), group, tags };
  const present = ({ tokenHash, ...d }) => ({ ...d, online: hub.isOnline(d.id), effective: store.displayConfig({ ...d }) });
  const myDevices = (req) => store.devices.filter((d) => d.tenantId === req.tenantId);

  const newClientToken = () => `krs_${crypto.randomBytes(32).toString('base64url')}`;

  /** A source must be another, non-mirroring client in the same workspace, "master", or "". */
  function mirrorSource(req, value, selfId) {
    if (value === '' || value === 'master') return value;
    const source = store.getDevice(v.ident(value, 'mirrorOf'), req.tenantId);
    if (source.id === selfId || source.mirrorOf) throw new v.HttpError(400, 'Choose a display that is not itself a mirror');
    return source.id;
  }

  // ---- Kairos dedicated client ----
  api.post('/kairos/clients', need('TenantAdmin'), (req, res) => {
    const body = v.obj(req.body);
    const token = newClientToken();
    const device = store.addDevice({
      name: v.str(body.name, 'name', { min: 1, max: 60 }), group: group(body.group ?? ''), tenantId: req.tenantId,
      kind: 'kairos', mirrorOf: mirrorSource(req, body.mirrorOf ?? 'master'), tokenHash: sha256(token),
    });
    audit(req, 'kairos.create', { id: device.id, name: device.name });
    res.status(201).json({ device: present(device), token });
  });
  api.post('/devices/:id/token', need('TenantAdmin'), (req, res) => {
    const device = store.getDevice(req.params.id, req.tenantId);
    if (device.kind !== 'kairos') throw new v.HttpError(400, 'Only Kairos clients use tokens');
    const token = newClientToken();
    store.updateDevice(device.id, { tokenHash: sha256(token) }, req.tenantId);
    hub.disconnect(device.id);
    audit(req, 'kairos.token', { id: device.id });
    res.json({ token });
  });
  api.get('/kairos/state', (req, res) => {
    const device = auth.authenticateClient(req);
    if (!device) throw new v.HttpError(401, 'Valid Kairos token required');
    req.tenantId = device.tenantId;
    res.json({ protocol: 1, serverTime: Date.now(), config: store.displayConfig(device) });
  });

  api.get('/devices', need('KioskViewer'), (req, res) => res.json({ devices: myDevices(req).map(present) }));
  api.get('/devices/:id/qr', need('KioskViewer'), async (req, res) => {
    const url = `${baseUrl(req)}/display/${store.getDevice(req.params.id, req.tenantId).slug}`;
    res.json({ url, qr: await QRCode.toDataURL(url, { margin: 1, width: 320 }) });
  });
  api.post('/pair/claim', need('TenantAdmin'), (req, res) => {
    claimLimit.check(clientIp(req));
    sweepPairings();
    const body = v.obj(req.body);
    const code = v.str(body.code, 'code', { pattern: /^\d{6}$/ });
    const pairing = [...pairings.values()].find((p) => p.code === code && !p.slug);
    if (!pairing) throw new v.HttpError(404, 'Pairing code not found or expired');
    const fields = v.pick(body, deviceShape);
    const kairos = pairing.client === 'kairos';
    const token = kairos ? newClientToken() : null;
    const device = store.addDevice({
      name: fields.name || `${kairos ? 'Kairos' : 'Display'} ${store.devices.length + 1}`, group: fields.group, tags: fields.tags, tenantId: req.tenantId,
      ...(kairos && { kind: 'kairos', mirrorOf: 'master', tokenHash: sha256(token) }),
    });
    Object.assign(pairing, { slug: device.slug, clientId: device.id, token });
    audit(req, 'device.pair', { id: device.id, name: device.name });
    dispatcher.emit('device.paired', req.tenantId, { id: device.id, name: device.name });
    res.status(201).json({ device: present(device) });
  });
  api.post('/devices', need('TenantAdmin'), (req, res) => {
    const fields = v.pick(req.body, { ...deviceShape, profile });
    if (!fields.name) throw new v.HttpError(400, 'name is required');
    const device = store.addDevice({ ...fields, tenantId: req.tenantId });
    audit(req, 'device.create', { id: device.id, name: device.name });
    res.status(201).json({ device: present(device) });
  });
  api.patch('/devices/:id', need('Operator'), (req, res) => {
    const patch = v.pick(req.body, { ...deviceShape, profile, blackout: v.bool });
    const current = store.getDevice(req.params.id, req.tenantId);
    if (req.body.mirrorOf !== undefined) {
      patch.mirrorOf = mirrorSource(req, req.body.mirrorOf, current.id);
      if (patch.mirrorOf && store.devices.some((d) => d.mirrorOf === current.id)) throw new v.HttpError(400, 'This display is already being mirrored');
    }
    if (patch.profile) {
      // Keys listed in "inherit" drop their override and follow the global default again.
      const merged = { ...current.profile, ...patch.profile };
      for (const key of v.list(req.body.inherit || [], 'inherit', (k, n) => v.str(k, n), 60)) delete merged[key];
      patch.profile = merged;
    }
    const device = store.updateDevice(current.id, patch, req.tenantId);
    audit(req, 'device.update', { id: device.id, fields: Object.keys(patch) });
    res.json({ device: present(device) });
  });
  api.delete('/devices/:id', need('TenantAdmin'), (req, res) => {
    const device = store.removeDevice(req.params.id, req.tenantId);
    audit(req, 'device.delete', { id: device.id, name: device.name });
    dispatcher.emit('device.deleted', req.tenantId, { id: device.id, name: device.name });
    res.json({ ok: true });
  });

  function runAction(req, device, action, body) {
    if (action === 'identify') hub.toDevice(device.id, { type: 'identify', seconds: 5 });
    else if (action === 'reload') hub.toDevice(device.id, { type: 'reload' });
    else if (action === 'chime') hub.ring(device, 'Test chime', 'test');
    else if (action === 'blackout') store.updateDevice(device.id, { blackout: !device.blackout });
    else if (action === 'message') {
      const text = v.str(body.text, 'text', { max: 240 });
      const seconds = v.num(body.seconds ?? 60, 'seconds', { min: 5, max: 86400 });
      store.updateDevice(device.id, { banner: text ? { text, expiresAt: Date.now() + seconds * 1000 } : null });
    } else if (action === 'clone') {
      if (device.kind === 'kairos') throw new v.HttpError(400, 'Add a new Kairos client instead of cloning');
      store.addDevice({ name: `${device.name} copy`.slice(0, 60), tenantId: device.tenantId, group: device.group, tags: [...device.tags], profile: structuredClone(device.profile), mirrorOf: device.mirrorOf });
    } else if (action === 'delete') store.removeDevice(device.id, req.tenantId);
  }
  const ACTIONS = ['identify', 'reload', 'chime', 'blackout', 'message', 'clone', 'delete'];
  const actionRole = (action) => (['clone', 'delete'].includes(action) ? 'TenantAdmin' : 'Operator');

  api.post('/devices/:id/actions/:action', need('Operator'), (req, res) => {
    const action = v.oneOf(req.params.action, 'action', ACTIONS);
    if (!hasRole(req.principal, actionRole(action))) throw new v.HttpError(403, 'Insufficient role');
    runAction(req, store.getDevice(req.params.id, req.tenantId), action, req.body || {});
    audit(req, `device.${action}`, { id: req.params.id });
    res.json({ ok: true });
  });
  api.post('/groups/actions/:action', need('Operator'), (req, res) => {
    const action = v.oneOf(req.params.action, 'action', ACTIONS.filter((a) => a !== 'clone'));
    if (!hasRole(req.principal, actionRole(action))) throw new v.HttpError(403, 'Insufficient role');
    const name = group(v.obj(req.body).group ?? '');
    // An empty group name targets every display in the workspace.
    const targets = myDevices(req).filter((d) => !name || d.group === name);
    for (const device of targets) runAction(req, device, action, req.body);
    audit(req, `group.${action}`, { group: name || '*', count: targets.length });
    res.json({ ok: true, count: targets.length });
  });

  api.post('/devices/:id/clocks/:kind/:action', need('Operator'), (req, res) => {
    const device = store.getDevice(req.params.id, req.tenantId);
    const kind = v.oneOf(req.params.kind, 'kind', ['timer', 'stopwatch']);
    const action = v.oneOf(req.params.action, 'action', ['start', 'pause', 'reset', 'set', 'lap']);
    const value = action === 'set' ? v.num(req.body?.durationMs, 'durationMs', { min: 1000, max: 359999000 }) : undefined;
    const [scope, id] = store.scopeFor(device);
    const clock = store.actOnClock(req.tenantId, scope, id, kind, action, value);
    audit(req, `${kind}.${action}`, { scope, id });
    res.json({ clock });
  });

  // ---- Master timekeeper and broadcast ----
  const masterState = (req) => ({ clock: store.getMaster(req.tenantId), broadcast: Boolean(store.getTenant(req.tenantId).broadcast) });
  api.get('/master', need('KioskViewer'), (req, res) => res.json(masterState(req)));
  api.post('/master/broadcast', need('Operator'), (req, res) => {
    store.getTenant(req.tenantId).broadcast = v.bool(v.obj(req.body).enabled, 'enabled');
    store.save('tenants', { type: 'tenants', tenantId: req.tenantId });
    audit(req, 'master.broadcast', { enabled: req.body.enabled });
    res.json(masterState(req));
  });
  api.post('/master/:action', need('Operator'), (req, res) => {
    const action = v.oneOf(req.params.action, 'action', ['start', 'pause', 'reset', 'lap', 'load']);
    let steps;
    if (action === 'load') {
      steps = v.list(req.body?.steps, 'steps', (s, n) => ({
        label: v.str(v.obj(s, n).label, `${n}.label`, { min: 1, max: 30 }),
        seconds: v.num(s.seconds, `${n}.seconds`, { min: 1, max: 359999 }),
      }), 40);
      if (!steps.length) throw new v.HttpError(400, 'steps must not be empty');
    }
    store.actOnMaster(req.tenantId, action, steps);
    audit(req, `master.${action}`, {});
    res.json(masterState(req));
  });

  // ---- System status for the console ----
  const directorySize = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, e) => {
    const full = path.join(dir, e.name);
    return sum + (e.isDirectory() ? directorySize(full) : e.isFile() ? fs.statSync(full).size : 0);
  }, 0);
  let cpuMark = { usage: process.cpuUsage(), at: Date.now() };
  api.get('/status', need('KioskViewer'), (req, res) => {
    const used = process.cpuUsage(cpuMark.usage);
    const cpu = (used.user + used.system) / 1000 / Math.max(1, Date.now() - cpuMark.at) * 100;
    cpuMark = { usage: process.cpuUsage(), at: Date.now() };
    res.json({
      node: process.version, rss: process.memoryUsage().rss, cpu: Math.round(cpu * 10) / 10,
      clients: hub.stats().connections, storageBytes: directorySize(appdata.base), healthy: appdata.healthProbe().ok,
      lastBackup: listSnapshots(appdata)[0]?.createdAt || null,
      workspaces: req.principal.role === 'SuperAdmin' ? store.tenants.tenants.length : 1,
      users: store.tenants.users.filter((u) => u.tenantId === req.tenantId).length,
    });
  });

  // ---- Schedules ----
  const alarmShape = (input) => {
    const a = v.obj(input, 'alarm');
    return {
      time: v.hhmm(a.time, 'time'), label: v.str(a.label ?? 'Alarm', 'label', { max: 80 }),
      days: v.list(a.days ?? [], 'days', (d, n) => v.num(d, n, { min: 0, max: 6 }), 7),
      group: group(a.group ?? ''), timeZone: v.timeZone(a.timeZone ?? '', 'timeZone'), enabled: v.bool(a.enabled ?? true, 'enabled'),
    };
  };
  const playlistShape = (input) => {
    const p = v.obj(input, 'playlist');
    return {
      name: v.str(p.name, 'name', { min: 1, max: 60 }),
      items: v.list(p.items, 'items', (item, n) => ({
        mode: v.oneOf(v.obj(item, n).mode, `${n}.mode`, v.MODES.filter((m) => m !== 'slideshow')),
        seconds: v.num(item.seconds, `${n}.seconds`, { min: 5, max: 3600 }),
      }), 20),
    };
  };
  api.get('/schedules', need('KioskViewer'), (req, res) => {
    const s = store.schedules;
    res.json({
      alarms: s.alarms.filter((a) => a.tenantId === req.tenantId),
      playlists: s.playlists.filter((p) => p.tenantId === req.tenantId),
      dim: s.dim[req.tenantId] || { enabled: false, start: '22:00', end: '07:00', level: 0.7 },
    });
  });
  function collection(route, key, shape, prefix) {
    api.post(route, need('Operator'), (req, res) => {
      if (store.schedules[key].filter((x) => x.tenantId === req.tenantId).length >= 100) throw new v.HttpError(409, 'Limit of 100 reached');
      const item = { id: store.newId(prefix), tenantId: req.tenantId, ...shape(req.body) };
      store.schedules[key].push(item);
      store.save('schedules', { type: key, tenantId: req.tenantId });
      audit(req, `${prefix}.create`, { id: item.id });
      res.status(201).json({ item });
    });
    api.delete(`${route}/:id`, need('Operator'), (req, res) => {
      const before = store.schedules[key].length;
      store.schedules[key] = store.schedules[key].filter((x) => !(x.id === req.params.id && x.tenantId === req.tenantId));
      if (store.schedules[key].length === before) throw new v.HttpError(404, 'Not found');
      store.save('schedules', { type: key, tenantId: req.tenantId });
      audit(req, `${prefix}.delete`, { id: req.params.id });
      res.json({ ok: true });
    });
  }
  collection('/schedules/alarms', 'alarms', alarmShape, 'alarm');
  collection('/schedules/playlists', 'playlists', playlistShape, 'playlist');
  api.put('/schedules/dim', need('Operator'), (req, res) => {
    const d = v.obj(req.body);
    store.schedules.dim[req.tenantId] = { enabled: v.bool(d.enabled, 'enabled'), start: v.hhmm(d.start, 'start'), end: v.hhmm(d.end, 'end'), level: v.num(d.level, 'level', { min: 0.1, max: 0.95 }) };
    store.save('schedules', { type: 'dim', tenantId: req.tenantId });
    audit(req, 'dim.update', store.schedules.dim[req.tenantId]);
    res.json({ dim: store.schedules.dim[req.tenantId] });
  });

  // ---- Assets ----
  api.get('/assets/:kind', need('KioskViewer'), (req, res) => {
    if (!ASSET_KINDS[req.params.kind]) throw new v.HttpError(404, 'Unknown asset kind');
    res.json({ files: appdata.listAssets(req.params.kind, req.tenantId) });
  });
  api.delete('/assets/:kind/:name', need('Operator'), (req, res) => {
    appdata.deleteAsset(req.params.kind, req.tenantId, req.params.name);
    audit(req, 'asset.delete', { kind: req.params.kind, name: req.params.name });
    res.json({ ok: true });
  });

  // ---- Workspaces, users, API keys ----
  api.get('/tenants', need('KioskViewer'), (req, res) => {
    const all = store.tenants.tenants;
    res.json({ tenants: req.principal.role === 'SuperAdmin' ? all : all.filter((t) => t.id === req.tenantId) });
  });
  api.post('/tenants', need('SuperAdmin'), (req, res) => {
    const body = v.obj(req.body);
    const tenant = store.addTenant({ name: v.str(body.name, 'name', { min: 1, max: 60 }), timeZone: v.timeZone(body.timeZone ?? '', 'timeZone') });
    audit(req, 'tenant.create', { id: tenant.id, name: tenant.name });
    res.status(201).json({ tenant });
  });
  api.patch('/tenant', need('TenantAdmin'), (req, res) => {
    const tenant = store.getTenant(req.tenantId);
    const fields = v.pick(req.body, { name: (x) => v.str(x, 'name', { min: 1, max: 60 }), timeZone: v.timeZone });
    if (req.body.branding) {
      Object.assign(tenant.branding, v.pick(req.body.branding, {
        name: (x) => v.str(x, 'branding.name', { max: 60 }),
        accent: (x) => (x === '' ? '' : v.hexColor(x, 'accent')),
        logo: (x) => v.str(x, 'logo', { max: 160, pattern: /^$|^[A-Za-z0-9_-]+\.[a-z0-9]{2,4}$/ }),
      }, 'branding'));
    }
    Object.assign(tenant, fields);
    store.save('tenants', { type: 'tenants', tenantId: tenant.id });
    audit(req, 'tenant.update', { id: tenant.id });
    res.json({ tenant });
  });
  api.delete('/tenants/:id', need('SuperAdmin'), (req, res) => {
    store.removeTenant(req.params.id);
    audit(req, 'tenant.delete', { id: req.params.id });
    res.json({ ok: true });
  });

  const grantable = (req, role) => {
    v.oneOf(role, 'role', ROLES);
    if (!hasRole(req.principal, role)) throw new v.HttpError(403, 'You cannot grant a role above your own');
    return role;
  };
  api.get('/users', need('TenantAdmin'), (req, res) => res.json({ users: store.tenants.users.filter((u) => u.tenantId === req.tenantId).map(publicUser) }));
  api.post('/users', need('TenantAdmin'), async (req, res) => {
    const body = v.obj(req.body);
    const user = store.addUser({
      username: v.str(body.username, 'username', { min: 3, max: 120, pattern: /^[A-Za-z0-9._@+-]+$/ }),
      passwordHash: await hashPassword(v.str(body.password, 'password', { min: 10, max: 200 })),
      role: grantable(req, body.role), tenantId: req.tenantId,
    });
    audit(req, 'user.create', { username: user.username, role: user.role });
    res.status(201).json({ user: publicUser(user) });
  });
  api.delete('/users/:id', need('TenantAdmin'), (req, res) => {
    const user = store.tenants.users.find((u) => u.id === req.params.id && u.tenantId === req.tenantId);
    if (!user) throw new v.HttpError(404, 'User not found');
    if (user.id === req.principal.id) throw new v.HttpError(409, 'You cannot delete yourself');
    grantable(req, user.role);
    store.tenants.users = store.tenants.users.filter((u) => u !== user);
    store.save('tenants');
    audit(req, 'user.delete', { username: user.username });
    res.json({ ok: true });
  });
  api.get('/apikeys', need('TenantAdmin'), (req, res) => res.json({ keys: store.tenants.apiKeys.filter((k) => k.tenantId === req.tenantId).map(({ hash, ...k }) => k) }));
  api.post('/apikeys', need('TenantAdmin'), (req, res) => {
    const body = v.obj(req.body);
    const token = `chr_${crypto.randomBytes(32).toString('base64url')}`;
    const key = { id: store.newId('key'), name: v.str(body.name, 'name', { min: 1, max: 60 }), role: grantable(req, body.role), tenantId: req.tenantId, hash: sha256(token), createdAt: new Date().toISOString() };
    store.tenants.apiKeys.push(key);
    store.save('tenants');
    audit(req, 'apikey.create', { id: key.id, role: key.role });
    res.status(201).json({ id: key.id, token });
  });
  api.delete('/apikeys/:id', need('TenantAdmin'), (req, res) => {
    const key = store.tenants.apiKeys.find((k) => k.id === req.params.id && k.tenantId === req.tenantId);
    if (!key) throw new v.HttpError(404, 'API key not found');
    grantable(req, key.role);
    store.tenants.apiKeys = store.tenants.apiKeys.filter((k) => k !== key);
    store.save('tenants');
    audit(req, 'apikey.delete', { id: key.id });
    res.json({ ok: true });
  });

  // ---- Server settings, license, webhooks ----
  const safeSettings = () => {
    const s = structuredClone(store.settings);
    if (s.smtp.password) s.smtp.password = SECRET_MASK;
    if (s.oidc.clientSecret) s.oidc.clientSecret = SECRET_MASK;
    s.webhooks = s.webhooks.map(({ secret, routingKey, ...h }) => h);
    return s;
  };
  const secretField = (next, previous) => (next === SECRET_MASK ? previous : v.str(next, 'secret', { max: 500 }));
  const httpUrl = (value, name) => {
    const text = v.str(value, name, { min: 8, max: 500 });
    let url;
    try { url = new URL(text); } catch { throw new v.HttpError(400, `${name} must be a URL`); }
    if (!['http:', 'https:'].includes(url.protocol)) throw new v.HttpError(400, `${name} must be http or https`);
    return text;
  };

  api.get('/settings', need('SuperAdmin'), (req, res) => res.json({ settings: safeSettings() }));
  api.patch('/settings', need('SuperAdmin'), (req, res) => {
    const body = v.obj(req.body);
    const s = store.settings;
    if (body.serverName !== undefined) s.serverName = v.str(body.serverName, 'serverName', { min: 1, max: 60 });
    if (body.publicUrl !== undefined) s.publicUrl = body.publicUrl ? httpUrl(body.publicUrl, 'publicUrl') : '';
    if (body.defaultProfile) Object.assign(s.defaultProfile, profile(body.defaultProfile));
    if (body.smtp) {
      const next = v.pick(body.smtp, {
        enabled: v.bool, host: (x) => v.str(x, 'host', { max: 200 }), port: (x) => v.num(x, 'port', { min: 1, max: 65535 }), secure: v.bool,
        user: (x) => v.str(x, 'user', { max: 200 }), from: (x) => v.str(x, 'from', { max: 200 }), to: (x) => v.str(x, 'to', { max: 500 }),
      }, 'smtp');
      if (body.smtp.password !== undefined) next.password = secretField(body.smtp.password, s.smtp.password);
      Object.assign(s.smtp, next);
    }
    if (body.oidc) {
      const next = v.pick(body.oidc, { enabled: v.bool, issuer: (x) => (x ? httpUrl(x, 'issuer') : ''), clientId: (x) => v.str(x, 'clientId', { max: 300 }) }, 'oidc');
      if (body.oidc.clientSecret !== undefined) next.clientSecret = secretField(body.oidc.clientSecret, s.oidc.clientSecret);
      Object.assign(s.oidc, next);
    }
    store.save('settings', { type: 'settings' });
    audit(req, 'settings.update', { fields: Object.keys(body) });
    res.json({ settings: safeSettings() });
  });

  api.post('/webhooks', need('SuperAdmin'), (req, res) => {
    if (store.settings.webhooks.length >= 20) throw new v.HttpError(409, 'Limit of 20 webhooks reached');
    const body = v.obj(req.body);
    const hook = {
      id: store.newId('hook'), url: httpUrl(body.url, 'url'), enabled: true,
      format: v.oneOf(body.format ?? 'json', 'format', ['json', 'slack', 'pagerduty']),
      events: v.list(body.events, 'events', (e, n) => v.oneOf(e, n, EVENTS), EVENTS.length),
      routingKey: v.str(body.routingKey ?? '', 'routingKey', { max: 100 }),
      secret: crypto.randomBytes(32).toString('hex'),
    };
    store.settings.webhooks.push(hook);
    store.save('settings');
    audit(req, 'webhook.create', { id: hook.id });
    res.status(201).json({ id: hook.id, secret: hook.secret });
  });
  api.delete('/webhooks/:id', need('SuperAdmin'), (req, res) => {
    store.settings.webhooks = store.settings.webhooks.filter((h) => h.id !== req.params.id);
    store.save('settings');
    audit(req, 'webhook.delete', { id: req.params.id });
    res.json({ ok: true });
  });
  api.post('/webhooks/test', need('SuperAdmin'), async (req, res) => {
    const results = await dispatcher.emit('test', req.tenantId, { label: 'Test event' });
    res.json({ delivered: results.filter(Boolean).length, total: results.length });
  });
  api.post('/smtp/test', need('SuperAdmin'), async (req, res) => {
    let sent;
    try { sent = await dispatcher.sendMail('Chronos test', 'SMTP is configured correctly.'); }
    catch (err) { throw new v.HttpError(502, `SMTP failed: ${err.message}`); }
    if (!sent) throw new v.HttpError(400, 'Enable SMTP and set a host and recipient first');
    res.json({ ok: true });
  });

  api.get('/audit', need('TenantAdmin'), (req, res) => {
    const all = req.principal.role === 'SuperAdmin' && req.query.all === '1';
    res.json({ entries: store.readAudit(all ? null : req.tenantId, 300) });
  });
  api.get('/backup/export', need('SuperAdmin'), (req, res) => {
    audit(req, 'backup.export', {});
    res.attachment(`chronos-${new Date().toISOString().slice(0, 10)}.json.gz`).type('application/gzip').send(createBundle(appdata));
  });
  api.get('/backup/list', need('SuperAdmin'), (req, res) => res.json({ snapshots: listSnapshots(appdata) }));
  api.post('/backup/snapshot', need('SuperAdmin'), (req, res) => {
    const name = writeSnapshot(appdata, 'manual', store.settings.retention.backups);
    audit(req, 'backup.snapshot', { name });
    res.status(201).json({ name });
  });
  api.get('/backup/download/:name', need('SuperAdmin'), (req, res) => {
    if (!listSnapshots(appdata).some((s) => s.name === req.params.name)) throw new v.HttpError(404, 'Snapshot not found');
    res.download(appdata.resolve('backups', req.params.name));
  });
  api.get('/cast/discover', need('Operator'), async (req, res) => res.json(await discoverCastDevices()));

  api.use(() => { throw new v.HttpError(404, 'Unknown API route'); });

  // ---- Static files ----
  app.get('/assets/:kind/:name', (req, res) => {
    const { kind, name } = req.params;
    if (!ASSET_KINDS[kind] || !/^[A-Za-z0-9_-]+\.[a-z0-9]{2,4}$/.test(name)) return res.sendStatus(404);
    res.sendFile(appdata.resolve('assets', kind, name), { maxAge: '1d', dotfiles: 'allow' }, (err) => err && !res.headersSent && res.sendStatus(404));
  });
  app.get(['/display', '/display/:slug'], (req, res) => res.set('Cache-Control', 'no-cache').sendFile(path.join(PUBLIC_DIR, 'display.html')));
  app.use(express.static(PUBLIC_DIR, { setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));

  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) log.error('request failed', { requestId: req.id, error: err.message, stack: status === 500 ? err.stack : undefined });
    if (res.headersSent) return next(err);
    if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
    res.status(status).json({ error: status === 500 ? 'Internal server error' : err.message, requestId: req.id });
  });

  const daily = setInterval(() => {
    try { writeSnapshot(appdata, 'daily', store.settings.retention.backups); }
    catch (err) { log.error('daily backup failed', { error: err.message }); }
  }, 86400000);
  daily.unref();
  if (!listSnapshots(appdata).some((s) => s.name.startsWith('daily-') && Date.now() - Date.parse(s.createdAt) < 86400000)) {
    writeSnapshot(appdata, 'daily', store.settings.retention.backups);
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    ready = false;
    clearInterval(daily);
    await hub.close();
    if (server.listening) {
      const done = new Promise((resolve) => server.close(resolve));
      server.closeIdleConnections();
      const force = setTimeout(() => server.closeAllConnections(), 5000);
      await done;
      clearTimeout(force);
    }
    await Promise.race([dispatcher.drain(), new Promise((r) => setTimeout(r, 3000).unref())]);
  }

  return { app, server, store, appdata, hub, auth, initial, migration, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT) || 8080;
  const instance = await createApp().catch((err) => {
    log.error('startup failed', { error: err.message });
    process.exit(1);
  });
  const { migration, initial } = instance;
  log.info('storage ready', { dir: instance.appdata.base, schema: migration.to, upgradedFrom: migration.fresh ? null : migration.from, backup: migration.backup });
  if (initial) {
    log.warn('initial admin created; sign in and change the password', {
      username: initial.username,
      password: initial.password || '(from ADMIN_PASSWORD)',
      file: initial.password ? 'config/initial-admin.txt' : null,
    });
  }
  instance.server.listen(port, () => log.info('listening', { port }));
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, async () => {
      log.info('shutting down', { signal });
      await instance.close();
      process.exit(0);
    });
  }
}
