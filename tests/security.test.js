import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { hashPassword, verifyPassword, hasRole, createRateLimiter } from '../server/auth.js';
import { verifyIdToken } from '../server/oidc.js';
import { signPayload, createDispatcher } from '../server/webhooks.js';

test('passwords use salted scrypt', async () => {
  const hash = await hashPassword('correct horse battery');
  assert.notEqual(hash, await hashPassword('correct horse battery'));
  assert.equal(await verifyPassword('correct horse battery', hash), true);
  assert.equal(await verifyPassword('wrong', hash), false);
});

test('role ordering', () => {
  assert.equal(hasRole({ role: 'Operator' }, 'KioskViewer'), true);
  assert.equal(hasRole({ role: 'Operator' }, 'TenantAdmin'), false);
  assert.equal(hasRole(null, 'KioskViewer'), false);
});

test('rate limiter blocks then resets', () => {
  const limit = createRateLimiter({ max: 2, windowMs: 1000 });
  limit.check('a', 0);
  limit.check('a', 1);
  assert.throws(() => limit.check('a', 2), /Too many/);
  limit.check('a', 1001);
});

test('OIDC ID tokens are verified', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] };
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const make = (claims) => {
    const body = `${enc({ alg: 'RS256', kid: 'k1' })}.${enc(claims)}`;
    return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`;
  };
  const expected = { issuer: 'https://idp', clientId: 'app', nonce: 'n' };
  const good = { iss: 'https://idp', aud: 'app', nonce: 'n', exp: Date.now() / 1000 + 60, email: 'a@b.c' };
  assert.equal(verifyIdToken(make(good), jwks, expected).email, 'a@b.c');
  assert.throws(() => verifyIdToken(make({ ...good, aud: 'other' }), jwks, expected), /rejected/);
  assert.throws(() => verifyIdToken(`${enc({ alg: 'none' })}.${enc(good)}.x`, jwks, expected), /algorithm/);
});

test('webhooks are HMAC signed and retried on server errors', async () => {
  const calls = [];
  const dispatcher = createDispatcher({
    store: {}, baseDelayMs: 1,
    fetchImpl: async (url, options) => {
      calls.push(options);
      return { ok: calls.length > 1, status: calls.length > 1 ? 200 : 503 };
    },
  });
  const ok = await dispatcher.deliver({ id: 'h', url: 'http://x', secret: 's', format: 'json' }, { id: '1', type: 'test', data: {} });
  assert.equal(ok, true);
  assert.equal(calls.length, 2);
  const { headers, body } = calls[1];
  assert.equal(headers['x-chronos-signature'], signPayload('s', headers['x-chronos-timestamp'], body));
});
