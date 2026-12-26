import { startServer, tempDir } from './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

const nextMessage = (ws, type) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`no ${type} message`)), 4000);
  ws.on('message', function handler(data) {
    const msg = JSON.parse(data);
    if (msg.type !== type) return;
    clearTimeout(timer);
    ws.off('message', handler);
    resolve(msg);
  });
});

async function pairDisplay(app, admin, name) {
  const request = await app.anon('/api/pair/request', { method: 'POST' });
  assert.equal(request.status, 201);
  assert.match(request.data.code, /^\d{6}$/);
  assert.match(request.data.qr, /^data:image\/png/);
  const claim = await admin('/api/pair/claim', { method: 'POST', body: { code: request.data.code, name } });
  if (claim.status !== 201) return claim;
  const status = await app.anon('/api/pair/status', { method: 'POST', body: { pairingId: request.data.pairingId, secret: request.data.secret } });
  assert.equal(status.data.slug, claim.data.device.slug);
  return claim;
}

test('health, readiness, metrics and security headers', async (t) => {
  const app = await startServer(t);
  const health = await app.anon('/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.data.storage.ok, true);
  assert.equal((await app.anon('/readyz')).data.ready, true);
  assert.match((await app.anon('/metrics')).data.toString(), /chronos_http_requests_total/);
  assert.match(health.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await app.anon('/')).status, 200);
  assert.equal((await app.anon('/display/anything')).status, 200);
});

test('authentication, CSRF protection and rate limiting', async (t) => {
  const app = await startServer(t);
  assert.equal((await app.anon('/api/devices')).status, 401);
  const admin = await app.login();
  assert.equal((await admin('/api/devices')).status, 200);
  const crossSite = await admin('/api/devices', { method: 'POST', body: { name: 'x' }, headers: { origin: 'https://evil.example' } });
  assert.equal(crossSite.status, 403);
  let last;
  for (let i = 0; i < 11; i += 1) last = await app.anon('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'nope' } });
  assert.equal(last.status, 429);
  assert.ok(last.headers.get('retry-after'));
});

test('RBAC limits each role and API keys work', async (t) => {
  const app = await startServer(t);
  const admin = await app.login();
  const device = (await admin('/api/devices', { method: 'POST', body: { name: 'Lobby' } })).data.device;
  const tokens = {};
  for (const role of ['KioskViewer', 'Operator', 'TenantAdmin']) {
    const res = await admin('/api/apikeys', { method: 'POST', body: { name: role, role } });
    tokens[role] = app.client({ authorization: `Bearer ${res.data.token}` });
  }
  assert.equal((await tokens.KioskViewer('/api/devices')).status, 200);
  assert.equal((await tokens.KioskViewer(`/api/devices/${device.id}`, { method: 'PATCH', body: { name: 'no' } })).status, 403);
  assert.equal((await tokens.Operator(`/api/devices/${device.id}`, { method: 'PATCH', body: { name: 'yes' } })).status, 200);
  assert.equal((await tokens.Operator(`/api/devices/${device.id}`, { method: 'DELETE' })).status, 403);
  assert.equal((await tokens.Operator(`/api/devices/${device.id}/actions/delete`, { method: 'POST' })).status, 403);
  assert.equal((await tokens.TenantAdmin('/api/settings')).status, 403);
  assert.equal((await tokens.TenantAdmin('/api/users', { method: 'POST', body: { username: 'boss', password: 'long-password-1', role: 'SuperAdmin' } })).status, 403);
  assert.equal((await tokens.TenantAdmin('/api/backup/export')).status, 403);
  assert.ok((await admin('/api/audit')).data.entries.some((e) => e.action === 'device.update'));
  assert.doesNotMatch(JSON.stringify((await admin('/api/users')).data), /scrypt/);
});

test('input validation', async (t) => {
  const app = await startServer(t);
  const admin = await app.login();
  for (const body of [{ name: 'x', profile: { color: 'red' } }, { name: 'x', profile: { rotation: 45 } }, { name: '' }, { name: 'x', profile: { timeZone: 'Mars/Base' } }]) {
    assert.equal((await admin('/api/devices', { method: 'POST', body })).status, 400, JSON.stringify(body));
  }
  const bad = await admin('/api/devices', { method: 'POST', raw: '{oops', headers: { 'content-type': 'application/json' } });
  assert.equal(bad.status, 400);
  assert.equal((await admin('/api/nothing')).status, 404);
});

test('workspaces are isolated and pairing works end to end', async (t) => {
  const app = await startServer(t);
  const admin = await app.login();
  for (let i = 1; i <= 4; i += 1) assert.equal((await pairDisplay(app, admin, `S${i}`)).status, 201);
  const tenant = await admin('/api/tenants', { method: 'POST', body: { name: 'Client B' } });
  assert.equal(tenant.status, 201);
  assert.equal((await admin(`/api/devices?tenantId=${tenant.data.tenant.id}`)).data.devices.length, 0);
  const hook = { url: 'http://127.0.0.1:9/h', events: ['device.paired'] };
  assert.equal((await admin('/api/webhooks', { method: 'POST', body: hook })).status, 201);
});

test('displays receive config, time sync and live actions over WebSocket', async (t) => {
  const app = await startServer(t);
  const admin = await app.login();
  const { device } = (await admin('/api/devices', { method: 'POST', body: { name: 'Gym', group: 'Floor' } })).data;
  const ws = new WebSocket(`${app.base.replace('http', 'ws')}/ws?display=${device.slug}`);
  const first = await nextMessage(ws, 'config');
  assert.equal(first.config.name, 'Gym');

  const time = nextMessage(ws, 'time');
  ws.send(JSON.stringify({ type: 'time', t0: 5 }));
  assert.equal((await time).t0, 5);

  const identify = nextMessage(ws, 'identify');
  await admin(`/api/devices/${device.id}/actions/identify`, { method: 'POST', body: {} });
  assert.equal((await identify).seconds, 5);

  const banner = nextMessage(ws, 'config');
  const group = await admin('/api/groups/actions/message', { method: 'POST', body: { group: 'Floor', text: 'Closing soon', seconds: 30 } });
  assert.equal(group.data.count, 1);
  assert.equal((await banner).config.banner.text, 'Closing soon');

  const listed = (await admin('/api/devices')).data.devices[0];
  assert.equal(listed.online, true);

  const closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)));
  await admin(`/api/devices/${device.id}`, { method: 'DELETE' });
  assert.equal(await closed, 4004);
});

test('unauthenticated and cross-origin WebSockets are rejected', async (t) => {
  const app = await startServer(t);
  const url = `${app.base.replace('http', 'ws')}/ws`;
  for (const ws of [new WebSocket(url), new WebSocket(url, { origin: 'https://evil.example' })]) {
    await new Promise((resolve, reject) => {
      ws.on('error', resolve);
      ws.on('open', () => reject(new Error('should not open')));
    });
  }
});

test('linked groups share one timer; independent displays do not', async (t) => {
  const app = await startServer(t);
  const admin = await app.login();
  const make = async (name, sync) => (await admin('/api/devices', { method: 'POST', body: { name, group: 'G', profile: { mode: 'timer', sync } } })).data.device;
  const a = await make('A', 'group');
  const b = await make('B', 'group');
  const c = await make('C', 'independent');
  await admin(`/api/devices/${a.id}/clocks/timer/start`, { method: 'POST', body: {} });
  const list = (await admin('/api/devices')).data.devices;
  const running = Object.fromEntries(list.map((d) => [d.id, d.effective.clocks.timer.running]));
  assert.deepEqual(running, { [a.id]: true, [b.id]: true, [c.id]: false });
});

test('data survives restart, and export / verify / restore works', async (t) => {
  const dir = tempDir();
  const { createApp } = await import('../server/index.js');
  const first = await createApp({ appdataDir: dir });
  first.store.addDevice({ name: 'Persisted', tenantId: first.store.tenants.tenants[0].id });
  await first.close();

  const app = await startServer(t, { appdataDir: dir });
  assert.equal(app.initial, null);
  const admin = await app.login();
  assert.equal((await admin('/api/devices')).data.devices[0].name, 'Persisted');

  const bundle = (await admin('/api/backup/export')).data;
  const headers = { 'content-type': 'application/octet-stream' };
  assert.equal((await admin('/api/backup/verify', { method: 'POST', raw: bundle, headers })).data.ok, true);
  await admin('/api/devices', { method: 'POST', body: { name: 'Temporary' } });
  const restored = await admin('/api/backup/restore', { method: 'POST', raw: bundle, headers });
  assert.equal(restored.status, 200);
  assert.equal((await admin('/api/devices')).data.devices.length, 1);
  assert.ok(fs.existsSync(path.join(dir, 'backups', restored.data.safetySnapshot)));
});

test('master timer broadcast overrides displays without changing their profile, then chains intervals', async (t) => {
  const app = await startServer(t);
  const admin = await app.login();
  const { device } = (await admin('/api/devices', { method: 'POST', body: { name: 'Wall' } })).data;
  const steps = [{ label: 'Work', seconds: 1 }, { label: 'Break', seconds: 60 }];
  assert.equal((await admin('/api/master/load', { method: 'POST', body: { steps } })).status, 200);
  assert.equal((await admin('/api/master/load', { method: 'POST', body: { steps: [] } })).status, 400);
  await admin('/api/master/broadcast', { method: 'POST', body: { enabled: true } });
  await admin('/api/master/start', { method: 'POST', body: {} });
  let listed = (await admin('/api/devices')).data.devices[0];
  assert.equal(listed.effective.profile.mode, 'timer');
  assert.equal(listed.effective.clocks.timer.durationMs, 1000);
  app.hub.tick(Date.now() + 1500);
  assert.equal((await admin('/api/master')).data.clock.index, 1);
  await admin('/api/master/broadcast', { method: 'POST', body: { enabled: false } });
  listed = (await admin('/api/devices')).data.devices[0];
  assert.equal(listed.effective.profile.mode, 'clock');
  assert.equal(listed.id, device.id);
  const status = (await admin('/api/status')).data;
  assert.equal(status.healthy, true);
  assert.ok(status.storageBytes > 0);
});

test('Kairos pairs, mirrors a display and the master timer, and tokens can be rotated', async (t) => {
  const app = await startServer(t);
  const admin = await app.login();
  const wsUrl = `${app.base.replace('http', 'ws')}/ws?client=kairos`;

  const request = await app.anon('/api/pair/request', { method: 'POST', body: { client: 'kairos' } });
  const claim = await admin('/api/pair/claim', { method: 'POST', body: { code: request.data.code, name: 'Unit 1' } });
  assert.equal(claim.data.device.kind, 'kairos');
  assert.equal(claim.data.device.tokenHash, undefined);
  const secrets = { pairingId: request.data.pairingId, secret: request.data.secret };
  const { token, clientId } = (await app.anon('/api/pair/status', { method: 'POST', body: secrets })).data;
  assert.match(token, /^krs_/);
  assert.equal((await app.anon('/api/pair/status', { method: 'POST', body: secrets })).data.status, 'expired');

  // Client tokens grant no admin access, and Kairos clients are not open display URLs.
  const kairos = app.client({ authorization: `Bearer ${token}` });
  assert.equal((await kairos('/api/devices')).status, 401);
  assert.equal((await app.anon(`/api/display/${claim.data.device.slug}`)).status, 404);
  assert.equal((await app.anon('/api/kairos/state')).status, 401);
  assert.equal((await kairos('/api/kairos/state')).data.config.mirrorOf, 'master');

  const { device: wall } = (await admin('/api/devices', { method: 'POST', body: { name: 'Wall', profile: { visual: 'flip' } } })).data;
  const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${token}` } });
  await nextMessage(ws, 'config');
  const mirrored = nextMessage(ws, 'config');
  assert.equal((await admin(`/api/devices/${clientId}`, { method: 'PATCH', body: { mirrorOf: wall.id } })).status, 200);
  assert.equal((await mirrored).config.profile.visual, 'flip');

  const followed = nextMessage(ws, 'config');
  await admin(`/api/devices/${wall.id}`, { method: 'PATCH', body: { profile: { visual: 'analog' } } });
  assert.equal((await followed).config.profile.visual, 'analog');

  const ring = nextMessage(ws, 'ring');
  await admin(`/api/devices/${wall.id}/actions/chime`, { method: 'POST', body: {} });
  assert.equal((await ring).name, 'Unit 1');
  assert.equal((await admin(`/api/devices/${wall.id}`, { method: 'PATCH', body: { mirrorOf: clientId } })).status, 400);

  const closed = new Promise((resolve) => ws.on('close', resolve));
  const rotated = (await admin(`/api/devices/${clientId}/token`, { method: 'POST' })).data.token;
  assert.equal(await closed, 4001);
  assert.equal((await kairos('/api/kairos/state')).status, 401);

  const viaProtocol = new WebSocket(wsUrl, [`chronos.token.${rotated}`]);
  await nextMessage(viaProtocol, 'config');
  const reverted = nextMessage(viaProtocol, 'config');
  await admin(`/api/devices/${wall.id}`, { method: 'DELETE' });
  assert.equal((await reverted).config.mirrorOf, '');
  viaProtocol.close();
});
