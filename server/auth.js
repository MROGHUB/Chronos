import crypto from 'node:crypto';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { HttpError } from './validate.js';

const scrypt = promisify(crypto.scrypt);
export const ROLES = ['KioskViewer', 'Operator', 'TenantAdmin', 'SuperAdmin'];
export const COOKIE = 'chronos_session';
const SESSION_MS = 12 * 60 * 60 * 1000;

export const hasRole = (principal, minimum) => ROLES.indexOf(principal?.role) >= ROLES.indexOf(minimum);
export const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, salt, key] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64url');
  const actual = await scrypt(password, Buffer.from(salt, 'base64url'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

/** Fixed-window limiter keyed by caller. */
export function createRateLimiter({ max, windowMs }) {
  const hits = new Map();
  return {
    check(key, now = Date.now()) {
      if (hits.size > 10000) for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
      let entry = hits.get(key);
      if (!entry || entry.reset <= now) hits.set(key, (entry = { count: 0, reset: now + windowMs }));
      entry.count += 1;
      if (entry.count > max) {
        const err = new HttpError(429, 'Too many attempts. Try again later.');
        err.retryAfter = Math.ceil((entry.reset - now) / 1000);
        throw err;
      }
    },
    clear: (key) => hits.delete(key),
  };
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function createAuth(appdata, store) {
  const secretFile = 'config/session-secret.json';
  let secret = appdata.readJson(secretFile, null);
  if (!secret) {
    secret = { value: crypto.randomBytes(48).toString('base64url') };
    appdata.writeJson(secretFile, secret);
  }
  const mac = (body) => crypto.createHmac('sha256', secret.value).update(body).digest('base64url');

  function sign(data) {
    const body = Buffer.from(JSON.stringify(data)).toString('base64url');
    return `${body}.${mac(body)}`;
  }

  function unsign(token) {
    const [body, signature] = String(token || '').split('.');
    if (!body || !signature) return null;
    const expected = Buffer.from(mac(body));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
    try {
      const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return data.exp > Date.now() ? data : null;
    } catch {
      return null;
    }
  }

  const issueSession = (user) => sign({ uid: user.id, v: user.tokenVersion, exp: Date.now() + SESSION_MS });

  function userPrincipal(user) {
    return { kind: 'user', id: user.id, name: user.username, role: user.role, tenantId: user.tenantId };
  }

  /** Resolves a request (HTTP or WebSocket upgrade) to a principal or null. */
  function authenticate(req) {
    const header = req.headers.authorization || '';
    if (header.startsWith('Bearer ')) {
      const hash = sha256(header.slice(7).trim());
      const key = store.tenants.apiKeys.find((k) => k.hash === hash);
      return key ? { kind: 'apikey', id: key.id, name: key.name, role: key.role, tenantId: key.tenantId } : null;
    }
    const session = unsign(parseCookies(req.headers.cookie)[COOKIE]);
    if (!session) return null;
    const user = store.tenants.users.find((u) => u.id === session.uid);
    return user && user.tokenVersion === session.v ? userPrincipal(user) : null;
  }

  /**
   * Kairos token from "Authorization: Bearer krs_…", or from the WebSocket subprotocol
   * "chronos.token.krs_…" for runtimes that cannot set headers.
   */
  function authenticateClient(req) {
    const header = req.headers.authorization || '';
    const protocol = String(req.headers['sec-websocket-protocol'] || '').split(',')
      .map((p) => p.trim()).find((p) => p.startsWith('chronos.token.'));
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : protocol?.slice('chronos.token.'.length);
    if (!token?.startsWith('krs_')) return null;
    const hash = sha256(token);
    return store.devices.find((d) => d.kind === 'kairos' && d.tokenHash === hash) || null;
  }

  const decoy = hashPassword(crypto.randomUUID());

  async function login(username, password) {
    const user = store.tenants.users.find((u) => u.username.toLowerCase() === username.toLowerCase());
    // Always spend the hashing time so response timing does not reveal valid usernames.
    const ok = await verifyPassword(password, user?.passwordHash || (await decoy));
    if (!user || !ok) throw new HttpError(401, 'Invalid username or password');
    return user;
  }

  async function ensureInitialAdmin() {
    if (store.tenants.users.length) return null;
    const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(12).toString('base64url');
    const tenant = store.tenants.tenants[0] || store.addTenant({ name: 'Default Workspace' });
    store.addUser({ username: 'admin', passwordHash: await hashPassword(password), role: 'SuperAdmin', tenantId: tenant.id });
    if (!process.env.ADMIN_PASSWORD) {
      appdata.writeFileAtomic('config/initial-admin.txt', `username: admin\npassword: ${password}\n`);
    }
    return { username: 'admin', password: process.env.ADMIN_PASSWORD ? null : password };
  }

  function clearInitialAdminFile() {
    fs.rmSync(appdata.resolve('config/initial-admin.txt'), { force: true });
  }

  return { sign, unsign, issueSession, authenticate, authenticateClient, login, userPrincipal, ensureInitialAdmin, clearInitialAdminFile, sessionMs: SESSION_MS };
}
